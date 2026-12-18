import { createHash } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import type { FastifyPluginAsync } from 'fastify'
import sharp from 'sharp'
import { z } from 'zod'
import { DecodeBusy, MAX_FRAME_PIXELS, MAX_UPLOAD_BYTES, isCid, oneDecode, sniffImage } from '../images.js'
import { sessionAddress } from '../session.js'
import { address, cache } from './public.js'

/** An X handle, a Telegram username and a website, as stored (the database checks the same). */
export const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/
export const TG_USER = /^[A-Za-z0-9_]{5,32}$/
const BANNER_W = 1500
const BANNER_H = 500
// a banner source up to 12 MP: plenty for 1500 x 500, and a decode bomb stays small
const BANNER_MAX_PIXELS = 12_000_000

/** An https website of up to 100 characters, without credentials; null when it is not one. */
export function cleanWebsite(raw: string): string | null {
  let u: URL
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return null
  }
  if (u.username || u.password || !u.hostname.includes('.')) return null
  u.protocol = 'https:'
  const s = u.toString().replace(/\/$/, '')
  return s.length <= 100 ? s : null
}

/** "@name", "x.com/name" or "https://twitter.com/name" → "name". */
export const handleOf = (raw: string) =>
  raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(www\.)?(x\.com|twitter\.com|t\.me|telegram\.me)\//i, '')
    .replace(/^@/, '')
    .split(/[/?#]/, 1)[0]!

/** Letters, digits and underscores: no dots (a name must not pass for an NFD), no spaces or lookalikes. */
const NAME = /^[A-Za-z0-9_]{3,20}$/
/** Words a name may not contain: the platform, the team and the chain's big names. */
const BLOCKED_PARTS = ['qwoop', 'nextry', 'admin', 'official', 'support', 'moderator', 'algorand', 'tinyman', 'vestige', 'foundation', 'pera_', 'perawallet']
/** Names a wallet may not take as they are. */
const BLOCKED_WHOLE = new Set(['team', 'dev', 'devs', 'mod', 'mods', 'staff', 'system', 'bot', 'pera', 'algo', 'root', 'null', 'undefined'])
/** Control and invisible characters (zero-width, direction marks), never kept in a bio. */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁠-⁤﻿]/g

/** The team's own wallets, which may take the reserved names (qwoop_team and the like). Public addresses. */
export const TEAM_WALLETS: ReadonlySet<string> = new Set(['5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA'])

export function nameProblem(name: string, who?: string): string | null {
  if (!NAME.test(name)) return 'A name is 3 to 20 letters, digits or underscores.'
  const key = name.toLowerCase()
  if (who !== undefined && TEAM_WALLETS.has(who)) return null
  if (BLOCKED_WHOLE.has(key) || BLOCKED_PARTS.some((p) => key.includes(p))) return 'That name is reserved.'
  return null
}

export interface ProfileView {
  address: string
  name: string | null
  bio: string | null
  avatarCid: string | null
  /** A version of the banner (served at /v1/profiles/:address/banner?v=), null when there is none. */
  bannerV: string | null
  x: string | null
  telegram: string | null
  website: string | null
}

export const emptyProfile = (address: string): ProfileView => ({ address, name: null, bio: null, avatarCid: null, bannerV: null, x: null, telegram: null, website: null })

export async function readProfiles(db: QwoopDb, addresses: readonly string[]): Promise<Map<string, ProfileView>> {
  const out = new Map<string, ProfileView>()
  if (addresses.length === 0) return out
  const rows = await db
    .selectFrom('profiles as p')
    .innerJoin('accounts as a', 'a.address', 'p.address')
    .select(['p.address', 'p.name', 'p.bio', 'p.avatar_cid', 'p.banner_v', 'p.x', 'p.telegram', 'p.website'])
    .where('p.address', 'in', [...new Set(addresses)])
    .where('a.banned_at', 'is', null)
    .execute()
  for (const r of rows) out.set(r.address, { address: r.address, name: r.name, bio: r.bio, avatarCid: r.avatar_cid, bannerV: r.banner_v, x: r.x, telegram: r.telegram, website: r.website })
  return out
}

const body = z.object({
  name: z.string().trim().max(40).nullable(),
  bio: z.string().max(400).nullable(),
  avatarCid: z.string().trim().max(100).nullable(),
  // left out by an older page: the stored value stays
  x: z.string().max(60).nullable().optional(),
  telegram: z.string().max(60).nullable().optional(),
  website: z.string().max(200).nullable().optional(),
})

/**
 * GET /v1/profiles/:address   a wallet's own name, bio and picture (all null when it set none)
 * PUT /v1/me/profile          sets them; needs a wallet session. The name is unique (case ignored)
 *                             and the picture must be one this wallet pinned through POST /v1/me/image.
 * GET /v1/profiles/:address/banner   the banner, 1500 x 500 WebP (immutable with ?v=<bannerV>)
 * PUT /v1/me/banner           the banner from an uploaded image (raw PNG, JPEG, GIF or WebP body; the
 *                             first frame, cropped to 3:1, metadata dropped); needs a funded wallet's session
 * DELETE /v1/me/banner        removes it
 */
export function profilesRoutes(funded: (address: string) => Promise<boolean> = async () => false): FastifyPluginAsync {
  return async (app) => {
    const { db } = app.deps
    // the banner's body is the image itself (this plugin's own parser: Fastify scopes them per plugin)
    app.addContentTypeParser(['image/png', 'image/jpeg', 'image/gif', 'image/webp'], { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, b, done) => done(null, b))

    app.get('/profiles/:address', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { address: who } = z.object({ address }).parse(req.params)
      const p = (await readProfiles(db, [who])).get(who) ?? emptyProfile(who)
      cache(reply, 15)
      return p
    })

    app.put('/me/profile', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
      reply.header('cache-control', 'private, no-store')
      const who = await sessionAddress(db, req)
      if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
      const parsed = body.safeParse(req.body)
      if (!parsed.success) return reply.code(400).send({ error: 'bad_profile', message: 'Check the name, bio and picture.' })
      const name = parsed.data.name ? parsed.data.name : null
      const bio = parsed.data.bio ? parsed.data.bio.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim() || null : null
      const avatarCid = parsed.data.avatarCid ? parsed.data.avatarCid : null
      const links: { x?: string | null; telegram?: string | null; website?: string | null } = {}
      if (parsed.data.x !== undefined) {
        const h = parsed.data.x ? handleOf(parsed.data.x) : ''
        if (h !== '' && !X_HANDLE.test(h)) return reply.code(400).send({ error: 'bad_x', message: 'An X handle is up to 15 letters, digits or underscores.' })
        links.x = h || null
      }
      if (parsed.data.telegram !== undefined) {
        const h = parsed.data.telegram ? handleOf(parsed.data.telegram) : ''
        if (h !== '' && !TG_USER.test(h)) return reply.code(400).send({ error: 'bad_telegram', message: 'A Telegram username is 5 to 32 letters, digits or underscores.' })
        links.telegram = h || null
      }
      if (parsed.data.website !== undefined) {
        const raw = parsed.data.website?.trim() ?? ''
        const w = raw === '' ? null : cleanWebsite(raw)
        if (raw !== '' && w === null) return reply.code(400).send({ error: 'bad_website', message: 'A website is an https link of up to 100 characters.' })
        links.website = w
      }
      if (name !== null) {
        const problem = nameProblem(name, who)
        if (problem) return reply.code(400).send({ error: 'bad_name', message: problem })
      }
      if (bio !== null && bio.length > 160) return reply.code(400).send({ error: 'bad_bio', message: 'A bio is at most 160 characters.' })
      if (avatarCid !== null) {
        if (!isCid(avatarCid)) return reply.code(400).send({ error: 'bad_picture', message: 'Upload the picture again.' })
        const own = await db.selectFrom('images').select('cid').where('cid', '=', avatarCid).where('uploader', '=', who).executeTakeFirst()
        if (!own) return reply.code(400).send({ error: 'bad_picture', message: 'Upload the picture from this wallet first.' })
      }
      try {
        await db
          .insertInto('profiles')
          .values({ address: who, name, bio, avatar_cid: avatarCid, ...links, updated_at: new Date() })
          .onConflict((oc) => oc.column('address').doUpdateSet({ name, bio, avatar_cid: avatarCid, ...links, updated_at: new Date() }))
          .execute()
      } catch (e) {
        // the unique index on the lowercased name
        if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'name_taken', message: 'Another wallet has that name.' })
        throw e
      }
      return (await readProfiles(db, [who])).get(who) ?? emptyProfile(who)
    })

    app.get('/profiles/:address/banner', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { address: who } = z.object({ address }).parse(req.params)
      const r = await db
        .selectFrom('profiles as p')
        .innerJoin('accounts as a', 'a.address', 'p.address')
        .select(['p.banner', 'p.banner_v'])
        .where('p.address', '=', who)
        .where('a.banned_at', 'is', null)
        .executeTakeFirst()
      if (!r?.banner) return reply.code(404).header('cache-control', 'public, max-age=60').send({ error: 'not_found' })
      const v = (req.query as { v?: unknown }).v
      // a versioned link never changes; the bare one follows the latest banner
      reply.header('cache-control', v === r.banner_v ? 'public, max-age=31536000, immutable' : 'public, max-age=60')
      return reply.type('image/webp').send(r.banner)
    })

    app.put('/me/banner', { bodyLimit: MAX_UPLOAD_BYTES, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
      reply.header('cache-control', 'private, no-store')
      const who = await sessionAddress(db, req)
      if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
      if (!Buffer.isBuffer(req.body) || sniffImage(new Uint8Array(req.body)) === null) return reply.code(415).send({ error: 'not_an_image', message: 'PNG, JPEG, GIF or WebP only.' })
      if (!(await funded(who))) return reply.code(403).send({ error: 'fund_wallet_first', message: 'Fund this wallet with at least 1 ALGO first.' })
      let banner: Buffer
      try {
        // a fresh encoding (no EXIF, GPS or other metadata), the first frame of an animation
        // in the one decode slot, and at most 12 MP: a banner is 1500 x 500, a bigger source only costs memory
        const body = req.body
        banner = await oneDecode(() =>
          sharp(body, { limitInputPixels: Math.min(MAX_FRAME_PIXELS, BANNER_MAX_PIXELS), animated: false })
            .rotate()
            .resize(BANNER_W, BANNER_H, { fit: 'cover' })
            .webp({ quality: 80 })
            .toBuffer(),
        )
      } catch (e) {
        if (e instanceof DecodeBusy) throw e
        return reply.code(400).send({ error: 'not_an_image', message: 'The file does not open as an image.' })
      }
      if (banner.length > 400_000) banner = await sharp(banner).webp({ quality: 60 }).toBuffer()
      if (banner.length > 400_000) return reply.code(413).send({ error: 'too_large', message: 'Try a simpler image.' })
      const bannerV = createHash('sha256').update(banner).digest('hex').slice(0, 16)
      await db
        .insertInto('profiles')
        .values({ address: who, banner, banner_v: bannerV, updated_at: new Date() })
        .onConflict((oc) => oc.column('address').doUpdateSet({ banner, banner_v: bannerV, updated_at: new Date() }))
        .execute()
      return { bannerV }
    })

    app.delete('/me/banner', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
      reply.header('cache-control', 'private, no-store')
      const who = await sessionAddress(db, req)
      if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
      await db.updateTable('profiles').set({ banner: null, banner_v: null, updated_at: new Date() }).where('address', '=', who).execute()
      return { bannerV: null }
    })
  }
}
