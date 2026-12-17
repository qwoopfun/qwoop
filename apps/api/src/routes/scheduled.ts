import { randomUUID } from 'node:crypto'
import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { cidOfUrl } from '@qwoop/market'
import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { sessionAddress } from '../session.js'
import { cleanLinks, linksBody } from './links.js'
import { cache } from './public.js'
import { launchFieldProblem } from './tx.js'

/**
 * Scheduled launches (7 Dec). A launch's Window lasts 10 blocks (~28 s) from the launch, so it fills
 * only when people know when to be there: the creator names a time, the token gets a countdown page
 * (qwoop.fun/soon/<id>) and the bot announces it, and at that time the creator launches from that page.
 * Nothing is signed ahead: a group signed hours before would name curve boxes that other launches
 * have taken by then. The launch is the creator's own, as for any launch; a schedule counts as
 * launched once the creator's wallet has launched a token with its ticker after the schedule was made.
 */

/** The earliest and latest a launch may be scheduled, from now. */
export const SCHEDULE_MIN_MS = 10 * 60_000
export const SCHEDULE_MAX_MS = 7 * 24 * 3_600_000
/** Schedules a wallet may have waiting at once. */
export const SCHEDULE_MAX_OPEN = 3
/** A schedule nobody launched is shown as missed this long after its time, then dropped from the list. */
export const SCHEDULE_GRACE_MS = 6 * 3_600_000
const THESIS_MAX = 280

const CAP_MICRO = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)

export interface ScheduledView {
  id: string
  creator: string
  name: string
  ticker: string
  url: string
  thesis: string | null
  creatorBuy: string
  links: { website: string | null; x: string | null; telegram: string | null; discord: string | null }
  startsAt: number
  createdAt: number
  /** waiting: before its time or within the grace; launched: the token is live; missed; cancelled. */
  status: 'waiting' | 'launched' | 'missed' | 'cancelled'
  /** The launched token, once there is one. */
  launch: { factoryAppId: string; launchId: string; assetId: string } | null
}

type Row = {
  id: string
  creator: string
  name: string
  unit_name: string
  url: string
  thesis: string | null
  creator_buy: bigint
  website: string | null
  x: string | null
  telegram: string | null
  discord: string | null
  starts_at: Date
  cancelled_at: Date | null
  created_at: Date
  factory_app_id: bigint | null
  launch_id: bigint | null
  asset_id: bigint | null
}

/** The schedules, each with the creator's first launch of its ticker made after it, if any. */
function select(db: QwoopDb) {
  return db
    .selectFrom('scheduled_launches as s')
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('launches as l')
          .select(['l.factory_app_id', 'l.launch_id', 'l.asset_id'])
          .whereRef('l.creator', '=', 's.creator')
          .where(sql<boolean>`upper(l.unit_name) = s.unit_name`)
          .whereRef('l.launched_at', '>=', 's.created_at')
          .orderBy('l.launched_at', 'asc')
          .limit(1)
          .as('l'),
      (join) => join.onTrue(),
    )
    .select(['s.id', 's.creator', 's.name', 's.unit_name', 's.url', 's.thesis', 's.creator_buy', 's.website', 's.x', 's.telegram', 's.discord', 's.starts_at', 's.cancelled_at', 's.created_at', 'l.factory_app_id', 'l.launch_id', 'l.asset_id'])
}

export function viewOf(r: Row, now = Date.now()): ScheduledView {
  const launched = r.asset_id !== null && r.factory_app_id !== null && r.launch_id !== null
  const status: ScheduledView['status'] = launched ? 'launched' : r.cancelled_at !== null ? 'cancelled' : now > r.starts_at.getTime() + SCHEDULE_GRACE_MS ? 'missed' : 'waiting'
  return {
    id: r.id,
    creator: r.creator,
    name: r.name,
    ticker: r.unit_name,
    url: r.url,
    thesis: r.thesis,
    creatorBuy: r.creator_buy.toString(),
    links: { website: r.website, x: r.x, telegram: r.telegram, discord: r.discord },
    startsAt: r.starts_at.getTime(),
    createdAt: r.created_at.getTime(),
    status,
    launch: launched ? { factoryAppId: r.factory_app_id!.toString(), launchId: r.launch_id!.toString(), assetId: r.asset_id!.toString() } : null,
  }
}

const createBody = z.object({
  name: z.string().trim().min(1).max(32),
  unitName: z.string().trim().min(1).max(8).regex(/^[A-Za-z0-9$]+$/, 'letters and digits'),
  url: z.string().trim().max(96),
  thesis: z.string().trim().max(THESIS_MAX).optional(),
  creatorBuy: z.coerce.bigint().min(0n).max(10n ** 13n).default(0n),
  links: linksBody.optional(),
  /** Unix milliseconds. */
  startsAt: z.coerce.number().int().positive(),
})

/** Why a schedule is refused, in words for the creator; null when it is fine. */
export function scheduleProblem(b: z.infer<typeof createBody>, now = Date.now()): string | null {
  const field = launchFieldProblem({ name: b.name, unitName: b.unitName, url: b.url })
  if (field !== null) return field
  if (cidOfUrl(b.url) === null) return 'The image must be an IPFS link: ipfs://<CID> or https://<gateway>/ipfs/<CID>.'
  if (b.creatorBuy !== 0n && (b.creatorBuy < C.MIN_WINDOW_DEPOSIT || b.creatorBuy > CAP_MICRO)) return `Your first buy must be 0, or 0.1 to ${Number(CAP_MICRO) / 1e6} ALGO.`
  if (b.startsAt < now + SCHEDULE_MIN_MS) return 'Pick a time at least 10 minutes from now.'
  if (b.startsAt > now + SCHEDULE_MAX_MS) return 'Pick a time within the next 7 days.'
  return null
}

const idParam = z.object({ id: z.string().uuid() })

/**
 * GET    /v1/scheduled          the launches waiting for their time (and those within the grace), soonest first
 * GET    /v1/scheduled/:id      one, with its status and, once launched, its token
 * POST   /v1/scheduled          schedules one (a wallet session; at most 3 waiting per wallet)
 * DELETE /v1/scheduled/:id      cancels it (its creator's session)
 */
export const scheduledRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/scheduled', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_req, reply) => {
    const now = Date.now()
    // waiting (viewOf): not cancelled, within the grace, and no launch of it yet (the lateral found
    // none). All three in SQL: the limit used to come first, so 50 schedules launched or due in the
    // last 6 hours hid every later one
    const rows = (await select(db)
      .where('s.cancelled_at', 'is', null)
      .where('s.starts_at', '>', new Date(now - SCHEDULE_GRACE_MS))
      .where('l.asset_id', 'is', null)
      .orderBy('s.starts_at', 'asc')
      .limit(20)
      .execute()) as Row[]
    cache(reply, 5)
    return { scheduled: rows.map((r) => viewOf(r, now)).filter((v) => v.status === 'waiting').slice(0, 20), now }
  })

  app.get('/scheduled/:id', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const r = (await select(db).where('s.id', '=', id).executeTakeFirst()) as Row | undefined
    if (r === undefined) return reply.code(404).send({ error: 'scheduled_not_found' })
    cache(reply, 2)
    return { scheduled: viewOf(r), now: Date.now() }
  })

  app.post('/scheduled', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const parsed = createBody.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'bad_schedule', message: 'Check the name, ticker, image and time.' })
    const b = parsed.data
    const problem = scheduleProblem(b)
    if (problem !== null) return reply.code(400).send({ error: 'bad_schedule', message: problem })
    const links = b.links !== undefined ? cleanLinks(b.links) : { set: {} }
    if ('error' in links) return reply.code(400).send(links)
    const open = (await select(db).where('s.creator', '=', who).where('s.cancelled_at', 'is', null).where('s.starts_at', '>', new Date(Date.now() - SCHEDULE_GRACE_MS)).execute()) as Row[]
    if (open.map((r) => viewOf(r)).filter((v) => v.status === 'waiting').length >= SCHEDULE_MAX_OPEN)
      return reply.code(409).send({ error: 'too_many_scheduled', message: `You have ${SCHEDULE_MAX_OPEN} launches scheduled already. Launch or cancel one first.` })
    const id = randomUUID()
    await db
      .insertInto('scheduled_launches')
      .values({
        id,
        creator: who,
        name: b.name,
        unit_name: b.unitName.toUpperCase(),
        url: b.url,
        thesis: b.thesis ? b.thesis : null,
        creator_buy: b.creatorBuy,
        website: links.set.website ?? null,
        x: links.set.x ?? null,
        telegram: links.set.telegram ?? null,
        discord: links.set.discord ?? null,
        starts_at: new Date(b.startsAt),
      })
      .execute()
    const r = (await select(db).where('s.id', '=', id).executeTakeFirstOrThrow()) as Row
    return { scheduled: viewOf(r) }
  })

  app.delete('/scheduled/:id', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const { id } = idParam.parse(req.params)
    const r = await db.updateTable('scheduled_launches').set({ cancelled_at: new Date() }).where('id', '=', id).where('creator', '=', who).where('cancelled_at', 'is', null).executeTakeFirst()
    if (r.numUpdatedRows !== 1n) return reply.code(404).send({ error: 'scheduled_not_found' })
    return { ok: true }
  })
}
