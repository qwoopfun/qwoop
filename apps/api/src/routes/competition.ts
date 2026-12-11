import { randomUUID } from 'node:crypto'
import { textProblem } from '@qwoop/market'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { factoryField, resolveFactory } from '../launch.js'
import { sessionAddress } from '../session.js'
import { cleanBody } from './calls.js'
import { cleanLinks } from './links.js'
import { cleanWebsite } from './profiles.js'

/**
 * The competition (11 Dec). A creator enters one of their tokens in the open round, in the utility or the
 * meme category. The wallet session must be the token's creator, which proves the wallet: no proof
 * transaction. The list of entries is public (project, links, creator wallet); the contact for the video
 * call with the team is not. The team marks finalists, winners and entries that are out by hand.
 */

export interface Round {
  id: string
  /** Entries are accepted until this moment (ms). */
  closesAt: number
  /** When the team posts the results (ms). */
  resultsAt: number
}

/** The open round. Entries close Dec 13, 18:00 UTC; results Dec 14, 18:00 UTC (Lucian, 11 Dec). */
export const ROUND: Round = { id: 'dec-2026', closesAt: Date.UTC(2026, 11, 13, 18), resultsAt: Date.UTC(2026, 11, 14, 18) }

const uint = z.coerce.bigint().min(0n)
const opt = (max: number) => z.string().max(max * 2).optional().nullable()

const body = z.object({
  factoryAppId: factoryField,
  launchId: uint,
  category: z.enum(['utility', 'meme']),
  project: z.string().max(120),
  pitch: z.string().max(1200),
  demo: opt(200),
  xPost: opt(200),
  x: opt(60),
  telegram: opt(60),
  contact: z.string().max(240),
  timezone: opt(60),
  call: z.literal(true),
  agree: z.literal(true),
})
export type EntryBody = z.infer<typeof body>

const LIMITS: Record<'project' | 'pitch' | 'contact', [number, number, string]> = {
  project: [1, 60, 'the project name'],
  pitch: [20, 600, 'what you built'],
  contact: [2, 120, 'how we reach you'],
}

/** The entry as stored, cleaned, or why it is refused (words for the creator). */
export function cleanEntry(b: EntryBody): { row: Record<string, string | null> } | { message: string } {
  const row: Record<string, string | null> = {}
  for (const [k, [min, max, w]] of Object.entries(LIMITS)) {
    const v = cleanBody(String(b[k as keyof typeof LIMITS] ?? ''))
    const n = [...v].length
    if (n < min) return { message: `Fill in ${w}.` }
    if (n > max) return { message: `${w.charAt(0).toUpperCase()}${w.slice(1)} is at most ${max} characters.` }
    const bad = textProblem(v)
    if (bad !== null && (bad.startsWith('Slurs') || bad.startsWith('Keep it'))) return { message: `Check ${w}: ${bad}` }
    row[k] = v
  }
  const tz = cleanBody(b.timezone ?? '')
  if ([...tz].length > 60) return { message: 'The time zone is at most 60 characters.' }
  row.timezone = tz === '' ? null : tz

  const demoRaw = b.demo?.trim() ?? ''
  const demo = demoRaw === '' ? null : cleanWebsite(demoRaw)
  if (demoRaw !== '' && demo === null) return { message: 'The demo must be an https link.' }
  if (b.category === 'utility' && demo === null) return { message: 'A utility entry needs a link to the working product or a video of it.' }
  row.demo = demo

  const postRaw = b.xPost?.trim() ?? ''
  const post = postRaw === '' ? null : cleanWebsite(postRaw)
  if (postRaw !== '' && (post === null || !/^(x|twitter)\.com$/i.test(new URL(post).hostname.replace(/^(www|mobile)\./i, '')))) {
    return { message: 'The X post must be a link to a post on x.com.' }
  }
  row.xPost = post

  const links = cleanLinks({ x: b.x ?? null, telegram: b.telegram ?? null })
  if ('error' in links) return { message: links.message }
  row.x = links.set.x ?? null
  row.telegram = links.set.telegram ?? null
  return { row }
}

export interface EntryView {
  id: string
  round: string
  category: 'utility' | 'meme'
  assetId: string
  launchId: string
  factoryAppId: string
  name: string
  ticker: string
  creator: string
  project: string
  pitch: string
  demo: string | null
  xPost: string | null
  x: string | null
  telegram: string | null
  status: 'entered' | 'finalist' | 'winner' | 'out'
  reviewNote: string | null
  createdAt: number
}

/**
 * POST /v1/competition          enters a token the session's wallet created in the open round
 * GET  /v1/competition          the open round and its public list of entries (cached 30 s)
 * GET  /v1/competition/mine     the session's entries, with their status
 */
export const competitionRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const factories = app.deps.config.factoryAppIds

  const list = (where: { round?: string; creator?: string }) => {
    let q = db
      .selectFrom('competition_entries as e')
      .leftJoin('launches as l', (j) => j.onRef('l.factory_app_id', '=', 'e.factory_app_id').onRef('l.launch_id', '=', 'e.launch_id'))
      .select([
        'e.id',
        'e.round',
        'e.category',
        'e.asset_id',
        'e.launch_id',
        'e.factory_app_id',
        'l.name',
        'l.unit_name',
        'e.creator',
        'e.project',
        'e.pitch',
        'e.demo',
        'e.x_post',
        'e.x',
        'e.telegram',
        'e.status',
        'e.review_note',
        'e.created_at',
      ])
    if (where.round) q = q.where('e.round', '=', where.round)
    if (where.creator) q = q.where('e.creator', '=', where.creator)
    return q
      .orderBy('e.created_at', 'asc')
      .limit(200)
      .execute()
      .then((rows) =>
        rows.map(
          (r): EntryView => ({
            id: r.id,
            round: r.round,
            category: r.category,
            assetId: r.asset_id.toString(),
            launchId: r.launch_id.toString(),
            factoryAppId: r.factory_app_id.toString(),
            name: r.name ?? '',
            ticker: r.unit_name ?? '',
            creator: r.creator,
            project: r.project,
            pitch: r.pitch,
            demo: r.demo,
            xPost: r.x_post,
            x: r.x,
            telegram: r.telegram,
            status: r.status,
            reviewNote: r.review_note,
            createdAt: new Date(r.created_at).getTime(),
          }),
        ),
      )
  }

  app.post('/competition', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    if (Date.now() >= ROUND.closesAt) return reply.code(410).send({ error: 'closed', message: 'Entries for this round are closed.' })
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const parsed = body.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', message: 'Check the form: every required field, the video call and that the details are true.' })
    const b = parsed.data
    const factory = resolveFactory(factories, b.factoryAppId)
    const launch = await db.selectFrom('launches').select(['asset_id', 'creator']).where('factory_app_id', '=', factory).where('launch_id', '=', b.launchId).executeTakeFirst()
    if (launch === undefined) return reply.code(404).send({ error: 'launch_not_found' })
    if (launch.creator !== who) return reply.code(403).send({ error: 'not_creator', message: 'Sign in with the wallet that launched this token.' })
    const clean = cleanEntry(b)
    if ('message' in clean) return reply.code(400).send({ error: 'bad_request', message: clean.message })
    const r = clean.row
    const id = randomUUID()
    try {
      await db
        .insertInto('competition_entries')
        .values({
          id,
          round: ROUND.id,
          category: b.category,
          factory_app_id: factory,
          launch_id: b.launchId,
          asset_id: launch.asset_id,
          creator: who,
          project: r.project as string,
          pitch: r.pitch as string,
          demo: r.demo ?? null,
          x_post: r.xPost ?? null,
          x: r.x ?? null,
          telegram: r.telegram ?? null,
          contact: r.contact as string,
          timezone: r.timezone ?? null,
          review_note: null,
          reviewed_at: null,
        })
        .execute()
    } catch (e) {
      // the unique indexes: one entry per token and one per creator wallet in a round
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'already_entered', message: 'This wallet already has an entry in this round: one entry per creator.' })
      throw e
    }
    return { entry: { id, assetId: launch.asset_id.toString(), status: 'entered' } }
  })

  app.get('/competition', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=30')
    return { round: ROUND, entries: await list({ round: ROUND.id }) }
  })

  app.get('/competition/mine', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    return { entries: await list({ creator: who }) }
  })
}
