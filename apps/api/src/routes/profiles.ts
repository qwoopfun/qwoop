import type { QwoopDb } from '@qwoop/db'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { isCid } from '../images.js'
import { sessionAddress } from '../session.js'
import { address, cache } from './public.js'

/** Letters, digits and underscores: no dots (a name must not pass for an NFD), no spaces or lookalikes. */
const NAME = /^[A-Za-z0-9_]{3,20}$/
/** Words a name may not contain: the platform, the team and the chain's big names. */
const BLOCKED_PARTS = ['qwoop', 'nextry', 'admin', 'official', 'support', 'moderator', 'algorand', 'tinyman', 'vestige', 'foundation', 'pera_', 'perawallet']
/** Names a wallet may not take as they are. */
const BLOCKED_WHOLE = new Set(['team', 'dev', 'devs', 'mod', 'mods', 'staff', 'system', 'bot', 'pera', 'algo', 'root', 'null', 'undefined'])
/** Control and invisible characters (zero-width, direction marks), never kept in a bio. */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁠-⁤﻿]/g

export function nameProblem(name: string): string | null {
  if (!NAME.test(name)) return 'A name is 3 to 20 letters, digits or underscores.'
  const key = name.toLowerCase()
  if (BLOCKED_WHOLE.has(key) || BLOCKED_PARTS.some((p) => key.includes(p))) return 'That name is reserved.'
  return null
}

export interface ProfileView {
  address: string
  name: string | null
  bio: string | null
  avatarCid: string | null
}

export async function readProfiles(db: QwoopDb, addresses: readonly string[]): Promise<Map<string, ProfileView>> {
  const out = new Map<string, ProfileView>()
  if (addresses.length === 0) return out
  const rows = await db
    .selectFrom('profiles as p')
    .innerJoin('accounts as a', 'a.address', 'p.address')
    .select(['p.address', 'p.name', 'p.bio', 'p.avatar_cid'])
    .where('p.address', 'in', [...new Set(addresses)])
    .where('a.banned_at', 'is', null)
    .execute()
  for (const r of rows) out.set(r.address, { address: r.address, name: r.name, bio: r.bio, avatarCid: r.avatar_cid })
  return out
}

const body = z.object({
  name: z.string().trim().max(40).nullable(),
  bio: z.string().max(400).nullable(),
  avatarCid: z.string().trim().max(100).nullable(),
})

/**
 * GET /v1/profiles/:address   a wallet's own name, bio and picture (all null when it set none)
 * PUT /v1/me/profile          sets them; needs a wallet session. The name is unique (case ignored)
 *                             and the picture must be one this wallet pinned through POST /v1/me/image.
 */
export const profilesRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/profiles/:address', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const p = (await readProfiles(db, [who])).get(who) ?? { address: who, name: null, bio: null, avatarCid: null }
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
    if (name !== null) {
      const problem = nameProblem(name)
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
        .values({ address: who, name, bio, avatar_cid: avatarCid, updated_at: new Date() })
        .onConflict((oc) => oc.column('address').doUpdateSet({ name, bio, avatar_cid: avatarCid, updated_at: new Date() }))
        .execute()
    } catch (e) {
      // the unique index on the lowercased name
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'name_taken', message: 'Another wallet has that name.' })
      throw e
    }
    return { address: who, name, bio, avatarCid } satisfies ProfileView
  })
}
