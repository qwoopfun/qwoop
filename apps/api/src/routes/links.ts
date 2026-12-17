import type { QwoopDb } from '@qwoop/db'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { assetIdField } from '../schemas.js'
import { sessionAddress } from '../session.js'
import { TG_USER, X_HANDLE, cleanWebsite, handleOf } from './profiles.js'
import { cache } from './public.js'

/** A token's links as served: a cleaned https website, an X handle, a Telegram username, a Discord invite. */
export interface TokenLinks {
  website: string | null
  x: string | null
  telegram: string | null
  discord: string | null
}

export const NO_LINKS: TokenLinks = { website: null, x: null, telegram: null, discord: null }

/** An invite code: letters, digits and hyphens (vanity invites have hyphens). The database checks the same. */
const DISCORD_INVITE = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,32})\/?(?:[?#].*)?$/i

/** "discord.gg/abc" or "https://discord.com/invite/abc" → "https://discord.gg/abc"; null when it is not an invite. */
export function cleanDiscord(raw: string): string | null {
  const m = DISCORD_INVITE.exec(raw.trim())
  return m ? `https://discord.gg/${m[1]}` : null
}

/**
 * A token's links; all null when none were set, or when the wallet that set them is banned.
 * People's data: only the API reads it.
 */
export async function readTokenLinks(db: QwoopDb, assetId: bigint): Promise<TokenLinks> {
  const r = await db
    .selectFrom('token_links as t')
    .leftJoin('accounts as a', 'a.address', 't.updated_by')
    .select(['t.website', 't.x', 't.telegram', 't.discord'])
    .where('t.asset_id', '=', assetId)
    .where('a.banned_at', 'is', null)
    .executeTakeFirst()
  return r ? { website: r.website, x: r.x, telegram: r.telegram, discord: r.discord } : { ...NO_LINKS }
}

/** Many tokens' links in one read (the coins lists, 7 Dec), keyed by asset id; tokens with none are left out. */
export async function listTokenLinks(db: QwoopDb, assetIds: readonly bigint[]): Promise<Map<string, TokenLinks>> {
  const out = new Map<string, TokenLinks>()
  if (assetIds.length === 0) return out
  const rows = await db
    .selectFrom('token_links as t')
    .leftJoin('accounts as a', 'a.address', 't.updated_by')
    .select(['t.asset_id', 't.website', 't.x', 't.telegram', 't.discord'])
    .where('t.asset_id', 'in', [...assetIds])
    .where('a.banned_at', 'is', null)
    .execute()
  for (const r of rows) if (r.website || r.x || r.telegram || r.discord) out.set(r.asset_id.toString(), { website: r.website, x: r.x, telegram: r.telegram, discord: r.discord })
  return out
}

/**
 * Who may set a token's links: for a Qwoop launch its creator (the wallet that launched it), for any
 * other token the ASA's creator as the market indexer read it. Undefined when the API knows no such
 * token; null when it knows the token but not its creator yet.
 */
export async function linksEditor(db: QwoopDb, assetId: bigint): Promise<string | null | undefined> {
  const launch = await db.selectFrom('launches').select('creator').where('asset_id', '=', assetId).executeTakeFirst()
  if (launch) return launch.creator
  const asset = await db.selectFrom('market_assets').select(['creator', 'deleted']).where('asset_id', '=', assetId).executeTakeFirst()
  if (!asset || asset.deleted) return undefined
  return asset.creator
}

const assetParam = z.object({ assetId: assetIdField })
/** The links a form sends: left out, the stored value stays; null or "" clears it. */
export const linksBody = z.object({
  website: z.string().max(200).nullable().optional(),
  x: z.string().max(60).nullable().optional(),
  telegram: z.string().max(60).nullable().optional(),
  discord: z.string().max(200).nullable().optional(),
})
const body = linksBody

/** The links as stored, cleaned (an https website, handles, a discord.gg invite), or why one is refused. */
export function cleanLinks(d: z.infer<typeof linksBody>): { set: Partial<TokenLinks> } | { error: string; message: string } {
  const set: Partial<TokenLinks> = {}
  if (d.website !== undefined) {
    const raw = d.website?.trim() ?? ''
    const w = raw === '' ? null : cleanWebsite(raw)
    if (raw !== '' && w === null) return { error: 'bad_website', message: 'A website is an https link of up to 100 characters.' }
    set.website = w
  }
  if (d.x !== undefined) {
    const h = d.x ? handleOf(d.x) : ''
    if (h !== '' && !X_HANDLE.test(h)) return { error: 'bad_x', message: 'An X handle is up to 15 letters, digits or underscores.' }
    set.x = h || null
  }
  if (d.telegram !== undefined) {
    const h = d.telegram ? handleOf(d.telegram) : ''
    if (h !== '' && !TG_USER.test(h)) return { error: 'bad_telegram', message: 'A Telegram link is a public username: 5 to 32 letters, digits or underscores.' }
    set.telegram = h || null
  }
  if (d.discord !== undefined) {
    const raw = d.discord?.trim() ?? ''
    const c = raw === '' ? null : cleanDiscord(raw)
    if (raw !== '' && c === null) return { error: 'bad_discord', message: 'A Discord link is an invite: https://discord.gg/<code>.' }
    set.discord = c
  }
  return { set }
}

/** Stores a token's links (only the ones in `set`), as set by `who`. */
export async function writeTokenLinks(db: QwoopDb, assetId: bigint, set: Partial<TokenLinks>, who: string, o: { keep?: boolean } = {}): Promise<void> {
  const now = new Date()
  await db
    .insertInto('token_links')
    .values({ asset_id: assetId, ...set, updated_by: who, updated_at: now })
    // keep: links already saved stay as they are (a launch's links written after a late confirmation)
    .onConflict((oc) => (o.keep ? oc.column('asset_id').doNothing() : oc.column('asset_id').doUpdateSet({ ...set, updated_by: who, updated_at: now })))
    .execute()
}

/**
 * GET /v1/tokens/:assetId/links   a token's website, X, Telegram and Discord (null when not set), and
 *                                 the wallet that may change them
 * PUT /v1/tokens/:assetId/links   sets them; needs a wallet session of that wallet (the launch's creator
 *                                 for a Qwoop launch, the ASA's creator for any other token)
 */
export const linksRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/tokens/:assetId/links', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { assetId } = assetParam.parse(req.params)
    const [editor, links] = await Promise.all([linksEditor(db, assetId), readTokenLinks(db, assetId)])
    if (editor === undefined) return reply.code(404).send({ error: 'token_not_found' })
    cache(reply, 5)
    return { assetId, editor, links }
  })

  app.put('/tokens/:assetId/links', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const { assetId } = assetParam.parse(req.params)
    const parsed = body.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'bad_links', message: 'Check the links.' })
    const editor = await linksEditor(db, assetId)
    if (editor === undefined) return reply.code(404).send({ error: 'token_not_found' })
    if (editor !== who) return reply.code(403).send({ error: 'not_creator', message: "Only the token's creator wallet can change its links." })

    const c = cleanLinks(parsed.data)
    if ('error' in c) return reply.code(400).send(c)
    await writeTokenLinks(db, assetId, c.set, who)
    return { assetId, editor, links: await readTokenLinks(db, assetId) }
  })
}
