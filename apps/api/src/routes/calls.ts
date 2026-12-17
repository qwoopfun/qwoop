import { randomUUID } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { type RawBuilder, sql } from 'kysely'
import { z } from 'zod'
import { notHidden } from '../moderation.js'
import { uint } from '../schemas.js'
import { textProblem } from '@qwoop/market'
import { factoryField, resolveFactory } from '../launch.js'
import { SESSION_COOKIE, sessionAddress } from '../session.js'
import { type Position, hasPosition, marketCap, positionKey, positionsFor } from '../social.js'
import { address } from './public.js'

/**
 * Calls: a holder's short thesis about a coin they hold, shown with the position behind it (from
 * the indexed chain tables, never from what the writer says). Public reads under /v1/calls; writes
 * (post, like, follow) under /v1/me with the wallet session.
 */

export const CALL_MAX = 280
export const NOT_HOLDING = 'Buy first, then post a call.'
/** An id as Postgres's bigint holds it: a bigger one would be a database error (500), not a 400. */
const uuid = z.string().uuid()
/** The deepest the "top" tab pages (a day's best calls): an offset costs every row before it. */
export const TOP_MAX_OFFSET = 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const badCursor = () => Object.assign(new Error('invalid_cursor'), { statusCode: 400 })

/** Control characters and the bidi overrides that can disguise text; newlines stay, at most one blank line. */
export function cleanBody(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ ]{2,}/g, ' ')
    .trim()
}


interface CallRow {
  id: string
  author: string
  body: string
  created_at: Date
  factory_app_id: bigint
  launch_id: bigint
  asset_id: bigint
  name: string
  unit_name: string
  url: string
  image_cid: string | null
  status: string
  price: string
  called_price: string | null
  likes: number
  liked: boolean
  following: boolean
}

export interface CallItem {
  id: string
  author: string
  body: string
  time: number
  likes: number
  /** null when nobody is signed in. */
  liked: boolean | null
  following: boolean | null
  mine: boolean
  launch: { factoryAppId: bigint; launchId: bigint; assetId: bigint; ticker: string; name: string; url: string; imageCid: string | null; status: string }
  price: string
  marketCap: string
  /** The market cap at the last trade before the call (ALGO); null when nobody had traded yet. */
  calledMarketCap: string | null
  position: Position | null
}

export type Tab = 'all' | 'top' | 'following'

interface Query {
  tab: Tab
  me: string | null
  /** One launch's calls: both or neither. */
  factory?: bigint | undefined
  launchId?: bigint | undefined
  author?: string | undefined
  ids?: string[]
  cursor?: string | undefined
  limit: number
}

/**
 * A feed cursor as the API wrote it (`next`), or a 400: "o<offset>" on the top tab, at most
 * TOP_MAX_OFFSET, else "<ms>_<uuid>" with a real time and a real UUID (anything else would reach
 * Postgres as a bad cast, a 500).
 */
export function parseCursor(tab: Tab, cursor: string | undefined): { offset: number } | { at: Date; id: string } | null {
  if (cursor === undefined || cursor === '') return null
  if (tab === 'top') {
    const m = /^o(\d{1,4})$/.exec(cursor)
    if (m === null || Number(m[1]) > TOP_MAX_OFFSET) throw badCursor()
    return { offset: Number(m[1]) }
  }
  const m = /^(\d{10,16})_([0-9a-f-]{36})$/.exec(cursor)
  if (m === null) throw badCursor()
  const at = new Date(Number(m[1]))
  if (Number.isNaN(at.getTime()) || !UUID.test(m[2]!)) throw badCursor()
  return { at, id: m[2]! }
}

export async function loadCalls(db: QwoopDb, q: Query): Promise<{ calls: CallItem[]; next: string | null }> {
  const where: RawBuilder<unknown>[] = [sql`p.parent_id is null`, sql`a.banned_at is null`, notHidden]
  if (q.launchId !== undefined && q.factory !== undefined) where.push(sql`p.factory_app_id = ${q.factory} and p.launch_id = ${q.launchId}`)
  if (q.author !== undefined) where.push(sql`p.author = ${q.author}`)
  if (q.ids !== undefined) where.push(sql`p.id = any(${q.ids}::uuid[])`)
  if (q.tab === 'following') where.push(sql`p.author in (select followee from qwoop.follows where follower = ${q.me})`)
  if (q.tab === 'top') where.push(sql`p.created_at >= now() - interval '24 hours'`)
  const cur = parseCursor(q.tab, q.cursor)
  if (cur !== null && 'at' in cur) where.push(sql`(p.created_at, p.id) < (${cur.at}, ${cur.id}::uuid)`)
  const offset = cur !== null && 'offset' in cur ? cur.offset : 0
  const me = q.me
  const order = q.tab === 'top' ? sql`likes desc, p.created_at desc, p.id desc` : sql`p.created_at desc, p.id desc`
  const r = await sql<CallRow>`
    select p.id, p.author, p.body, p.created_at, p.factory_app_id, p.launch_id, l.asset_id, l.name, l.unit_name, l.url, l.image_cid, l.status,
      c.price::text as price,
      -- block_time first: it never goes down from one round to the next, so the order is the chain's,
      -- and it walks trades_launch_block_time straight to the row instead of every later trade
      (select tr.price_after::text from qwoop.trades tr where tr.factory_app_id = p.factory_app_id and tr.launch_id = p.launch_id and tr.block_time <= p.created_at
        order by tr.block_time desc, tr.round desc, tr.intra_round_offset desc, tr.event_index desc limit 1) as called_price,
      (select count(*) from qwoop.reactions r where r.post_id = p.id and r.kind = 'like')::int as likes,
      ${me ? sql`exists (select 1 from qwoop.reactions r where r.post_id = p.id and r.address = ${me} and r.kind = 'like')` : sql`false`} as liked,
      ${me ? sql`exists (select 1 from qwoop.follows f where f.follower = ${me} and f.followee = p.author)` : sql`false`} as following
    from qwoop.posts p
    join qwoop.accounts a on a.address = p.author
    join qwoop.launches l on l.factory_app_id = p.factory_app_id and l.launch_id = p.launch_id
    join qwoop.curves c on c.factory_app_id = p.factory_app_id and c.launch_id = p.launch_id
    where ${sql.join(where, sql` and `)}
    order by ${order}
    limit ${q.limit + 1} offset ${offset}`.execute(db)
  const more = r.rows.length > q.limit
  const rows = r.rows.slice(0, q.limit)
  const positions = await positionsFor(db, rows.map((x) => ({ address: x.author, factory: x.factory_app_id, launchId: x.launch_id })))
  const last = rows.at(-1)
  const next = !more || last === undefined ? null : q.tab === 'top' ? (offset + rows.length >= TOP_MAX_OFFSET ? null : `o${offset + rows.length}`) : `${last.created_at.getTime()}_${last.id}`
  return {
    next,
    calls: rows.map((x) => ({
      id: x.id,
      author: x.author,
      body: x.body,
      time: Math.floor(x.created_at.getTime() / 1000),
      likes: x.likes,
      liked: me ? x.liked : null,
      following: me ? x.following : null,
      mine: me === x.author,
      launch: { factoryAppId: x.factory_app_id, launchId: x.launch_id, assetId: x.asset_id, ticker: x.unit_name, name: x.name, url: x.url, imageCid: x.image_cid, status: x.status },
      price: x.price,
      marketCap: marketCap(x.price),
      calledMarketCap: x.called_price === null ? null : marketCap(x.called_price),
      position: positions.get(positionKey(x.author, x.factory_app_id, x.launch_id)) ?? null,
    })),
  }
}

/**
 * The author of a call the feed shows (loadCalls' rules: a top-level post, its writer not banned, neither
 * hidden, its launch indexed), or null. One row by its key: the like route needs no prices or positions.
 */
export async function shownCallAuthor(db: QwoopDb, id: string): Promise<string | null> {
  const r = await sql<{ author: string }>`
    select p.author from qwoop.posts p
    join qwoop.accounts a on a.address = p.author
    join qwoop.launches l on l.factory_app_id = p.factory_app_id and l.launch_id = p.launch_id
    join qwoop.curves c on c.factory_app_id = p.factory_app_id and c.launch_id = p.launch_id
    where p.id = ${id}::uuid and p.parent_id is null and a.banned_at is null and ${notHidden}`.execute(db)
  return r.rows[0]?.author ?? null
}

function publicCache(reply: FastifyReply, me: string | null, seconds: number): void {
  // a signed-in answer carries "liked" and "following": it is the reader's own, never shared
  if (me !== null) reply.header('cache-control', 'private, no-store')
  else reply.header('cache-control', `public, max-age=${Math.min(seconds, 5)}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 5}`)
}

const feedQuery = z.object({
  tab: z.enum(['all', 'top', 'following']).default('all'),
  launchId: uint.optional(),
  /** With launchId: the launch's factory (default: the current one). */
  factory: factoryField,
  author: address.optional(),
  cursor: z.string().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})

/** GET /v1/calls: the public feed; `tab=following` needs a session. */
export const callsRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const factories = app.deps.config.factoryAppIds

  // its own limit under the global one: every read runs the feed query (likes, positions, prices)
  app.get('/calls', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = feedQuery.parse(req.query)
    const factory = q.launchId !== undefined ? resolveFactory(factories, q.factory) : undefined
    const me = req.cookies[SESSION_COOKIE] !== undefined ? await sessionAddress(db, req) : null
    if (q.tab === 'following' && me === null) return reply.code(401).send({ error: 'sign_in_required' })
    publicCache(reply, me, 5)
    return loadCalls(db, { ...q, factory, me })
  })
}

declare module 'fastify' {
  interface FastifyRequest {
    caller: string
  }
}

/** Writes under /v1/me: post a call, like, follow. A sibling of meRoutes, with the same session rule. */
export const callsMeRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const factories = app.deps.config.factoryAppIds
  app.decorateRequest('caller', '')
  app.addHook('preHandler', async (req: FastifyRequest, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    req.caller = who
  })

  app.get('/calls/following', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const q = feedQuery.omit({ tab: true }).parse(req.query)
    const factory = q.launchId !== undefined ? resolveFactory(factories, q.factory) : undefined
    return loadCalls(db, { ...q, factory, tab: 'following', me: req.caller })
  })

  app.post('/calls', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    const input = z.object({ launchId: uint, factoryAppId: factoryField, body: z.string().max(2_000) }).parse(req.body)
    const factory = resolveFactory(factories, input.factoryAppId)
    const body = cleanBody(input.body)
    const length = [...body].length
    if (length === 0) return reply.code(400).send({ error: 'call_empty', message: 'Write something first.' })
    if (length > CALL_MAX) return reply.code(400).send({ error: 'call_too_long', message: `A call is at most ${CALL_MAX} characters.` })
    const problem = textProblem(body)
    if (problem !== null) return reply.code(400).send({ error: 'call_refused', message: problem })
    const launch = await db.selectFrom('launches').select('launch_id').where('factory_app_id', '=', factory).where('launch_id', '=', input.launchId).executeTakeFirst()
    if (launch === undefined) return reply.code(404).send({ error: 'launch_not_found' })
    const pos = (await positionsFor(db, [{ address: req.caller, factory, launchId: input.launchId }])).get(positionKey(req.caller, factory, input.launchId))
    if (!hasPosition(pos)) return reply.code(403).send({ error: 'not_holding', message: NOT_HOLDING })
    // the same text from the same wallet within a day is a repeat, not a new call (8 Dec)
    const repeat = await db
      .selectFrom('posts')
      .select('id')
      .where('author', '=', req.caller)
      .where(sql<boolean>`lower(body) = lower(${body})`)
      .where('created_at', '>', new Date(Date.now() - 24 * 3600_000))
      .executeTakeFirst()
    if (repeat !== undefined) return reply.code(409).send({ error: 'call_repeat', message: 'You already posted this call today.' })
    const id = randomUUID()
    // created_at in milliseconds, so the feed's cursor (ms + id) is exact
    await db.insertInto('posts').values({ id, factory_app_id: factory, launch_id: input.launchId, author: req.caller, parent_id: null, body, created_at: new Date() }).execute()
    const { calls } = await loadCalls(db, { tab: 'all', me: req.caller, ids: [id], limit: 1 })
    return { call: calls[0] ?? null }
  })

  app.delete('/calls/:id', async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params)
    const r = await db.deleteFrom('posts').where('id', '=', id).where('author', '=', req.caller).executeTakeFirst()
    if (r.numDeletedRows !== 1n) return reply.code(404).send({ error: 'call_not_found' })
    return { ok: true }
  })

  const likes = async (id: string) =>
    (await db.selectFrom('reactions').select(sql<number>`count(*)::int`.as('n')).where('post_id', '=', id).where('kind', '=', 'like').executeTakeFirstOrThrow()).n

  // likes order the top tab: a limit of their own, and none on one's own call
  const likeLimit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }
  app.post('/calls/:id/like', likeLimit, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params)
    const author = await shownCallAuthor(db, id)
    if (author === null) return reply.code(404).send({ error: 'call_not_found' })
    if (author === req.caller) return reply.code(400).send({ error: 'like_own_call', message: 'You cannot like your own call.' })
    await db.insertInto('reactions').values({ post_id: id, address: req.caller, kind: 'like', created_at: new Date() }).onConflict((oc) => oc.columns(['post_id', 'address', 'kind']).doNothing()).execute()
    return { liked: true, likes: await likes(id) }
  })

  app.delete('/calls/:id/like', likeLimit, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params)
    await db.deleteFrom('reactions').where('post_id', '=', id).where('address', '=', req.caller).where('kind', '=', 'like').execute()
    return { liked: false, likes: await likes(id) }
  })

  app.get('/follows', async (req) => {
    const rows = await db.selectFrom('follows').select('followee').where('follower', '=', req.caller).orderBy('created_at', 'desc').limit(1_000).execute()
    return { following: rows.map((r) => r.followee) }
  })

  app.post('/follows/:address', async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    if (who === req.caller) return reply.code(400).send({ error: 'follow_self', message: 'You cannot follow yourself.' })
    const n = await db.selectFrom('follows').select(sql<number>`count(*)::int`.as('n')).where('follower', '=', req.caller).executeTakeFirstOrThrow()
    if (n.n >= 1_000) return reply.code(409).send({ error: 'follows_full', message: 'You follow 1,000 wallets already.' })
    await db.insertInto('follows').values({ follower: req.caller, followee: who }).onConflict((oc) => oc.columns(['follower', 'followee']).doNothing()).execute()
    return { following: true }
  })

  app.delete('/follows/:address', async (req) => {
    const { address: who } = z.object({ address }).parse(req.params)
    await db.deleteFrom('follows').where('follower', '=', req.caller).where('followee', '=', who).execute()
    return { following: false }
  })
}
