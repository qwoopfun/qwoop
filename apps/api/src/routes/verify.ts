import { randomUUID } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import { textProblem } from '@qwoop/market'
import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { factoryField, resolveFactory } from '../launch.js'
import { sessionAddress } from '../session.js'
import { cleanBody } from './calls.js'
import { cleanLinks } from './links.js'
import { cleanWebsite } from './profiles.js'
import { VERIFIED_LABEL, verifiedAssets } from '../verified.js'

export { VERIFIED_LABEL, verifiedAssets }

/**
 * "Verify your project" (9 Dec). A creator asks the Qwoop team to check their token by hand: links,
 * what the token does, the team and its wallets, and whether the lead agrees to a short video call for
 * the identity check. No identity document is ever asked for or stored. The wallet session must be the
 * token's creator, which proves the wallet. The team reviews the request; an approved token gets the
 * 'qwoop-verified' label in the public moderation log, which is what the token page reads.
 */

/** Requests a wallet may send in a day, across its tokens. */
export const VERIFY_PER_DAY = 3

const uint = z.coerce.bigint().min(0n)
const text = (max: number) => z.string().max(max * 2)
const opt = (max: number) => z.string().max(max * 2).optional().nullable()

const body = z.object({
  factoryAppId: factoryField,
  launchId: uint,
  project: text(60),
  summary: text(280),
  utility: text(1500),
  website: opt(200),
  github: opt(200),
  demo: opt(200),
  docs: opt(200),
  x: opt(60),
  telegram: opt(60),
  team: text(1500),
  teamPublic: z.boolean(),
  teamWallets: opt(1500),
  tokenomics: opt(1500),
  contact: text(120),
  kycCall: z.boolean(),
  timezone: opt(60),
  agree: z.literal(true),
})
export type VerifyBody = z.infer<typeof body>

const LIMITS: Record<string, [number, number]> = { project: [1, 60], summary: [1, 280], utility: [20, 1500], team: [10, 1500], contact: [2, 120] }
const WORDS: Record<string, string> = { project: 'the project name', summary: 'the one-line summary', utility: 'what the token does', team: 'the team', contact: 'how we reach you' }

/** A link field: an https URL (github.com for GitHub), or null; undefined when it is refused. */
function link(raw: string | null | undefined, host?: RegExp): string | null | undefined {
  const v = raw?.trim() ?? ''
  if (v === '') return null
  const u = cleanWebsite(v)
  if (u === null) return undefined
  if (host && !host.test(new URL(u).hostname)) return undefined
  return u
}

/** The request as stored, cleaned, or why it is refused (words for the creator). */
export function cleanRequest(b: VerifyBody): { row: Record<string, string | boolean | null> } | { message: string } {
  const row: Record<string, string | boolean | null> = {}
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    const v = cleanBody(String(b[k as keyof VerifyBody] ?? ''))
    const n = [...v].length
    if (n < min) return { message: `Fill in ${WORDS[k] ?? k}.` }
    const w = WORDS[k] ?? k
    if (n > max) return { message: `${w.charAt(0).toUpperCase()}${w.slice(1)} is at most ${max} characters.` }
    const bad = textProblem(v)
    if (bad !== null && (bad.startsWith('Slurs') || bad.startsWith('Keep it'))) return { message: `Check ${WORDS[k] ?? k}: ${bad}` }
    row[k] = v
  }
  for (const k of ['teamWallets', 'tokenomics', 'timezone'] as const) {
    const v = cleanBody(b[k] ?? '')
    const max = k === 'timezone' ? 60 : 1500
    if ([...v].length > max) return { message: `That field is at most ${max} characters.` }
    row[k] = v === '' ? null : v
  }
  const website = link(b.website)
  if (website === undefined) return { message: 'The website must be an https link.' }
  const github = link(b.github, /(^|\.)github\.com$/i)
  if (github === undefined) return { message: 'GitHub must be a github.com link (a repo or your organization).' }
  const demo = link(b.demo)
  if (demo === undefined) return { message: 'The demo must be an https link.' }
  const docs = link(b.docs)
  if (docs === undefined) return { message: 'The docs must be an https link.' }
  const links = cleanLinks({ x: b.x ?? null, telegram: b.telegram ?? null })
  if ('error' in links) return { message: links.message }
  if (website === null && github === null && demo === null) return { message: 'Add at least one of: a website, a GitHub link or a demo.' }
  Object.assign(row, { website, github, demo, docs, x: links.set.x ?? null, telegram: links.set.telegram ?? null, teamPublic: b.teamPublic, kycCall: b.kycCall })
  return { row }
}

export interface VerifyView {
  id: string
  assetId: string
  launchId: string
  factoryAppId: string
  project: string
  status: 'pending' | 'approved' | 'rejected'
  reviewNote: string | null
  createdAt: number
  reviewedAt: number | null
}

/**
 * POST /v1/verify        sends a request for a token the session's wallet created
 * GET  /v1/verify/mine   the session's requests, newest first, with their status
 * GET  /v1/verified      ?assets=1,2,3 → which of them the team verified (public, cached)
 */
export const verifyRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const factories = app.deps.config.factoryAppIds

  app.post('/verify', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const parsed = body.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', message: 'Check the form: every required field, and tick that the details are true.' })
    const b = parsed.data
    const factory = resolveFactory(factories, b.factoryAppId)
    const launch = await db.selectFrom('launches').select(['asset_id', 'creator']).where('factory_app_id', '=', factory).where('launch_id', '=', b.launchId).executeTakeFirst()
    if (launch === undefined) return reply.code(404).send({ error: 'launch_not_found' })
    if (launch.creator !== who) return reply.code(403).send({ error: 'not_creator', message: 'Sign in with the wallet that launched this token.' })
    const clean = cleanRequest(b)
    if ('message' in clean) return reply.code(400).send({ error: 'bad_request', message: clean.message })
    const today = await db.selectFrom('verify_requests').select(sql<number>`count(*)::int`.as('n')).where('creator', '=', who).where('created_at', '>', new Date(Date.now() - 86_400_000)).executeTakeFirstOrThrow()
    if (today.n >= VERIFY_PER_DAY) return reply.code(429).send({ error: 'too_many', message: 'You sent a few requests today already. We review every one: try again tomorrow.' })
    const r = clean.row
    const id = randomUUID()
    try {
      await db
        .insertInto('verify_requests')
        .values({
          id,
          factory_app_id: factory,
          launch_id: b.launchId,
          asset_id: launch.asset_id,
          creator: who,
          project: r.project as string,
          summary: r.summary as string,
          utility: r.utility as string,
          website: r.website as string | null,
          github: r.github as string | null,
          demo: r.demo as string | null,
          docs: r.docs as string | null,
          x: r.x as string | null,
          telegram: r.telegram as string | null,
          team: r.team as string,
          team_public: r.teamPublic as boolean,
          team_wallets: r.teamWallets as string | null,
          tokenomics: r.tokenomics as string | null,
          contact: r.contact as string,
          kyc_call: r.kycCall as boolean,
          timezone: r.timezone as string | null,
          review_note: null,
          reviewed_at: null,
        })
        .execute()
    } catch (e) {
      // the partial unique index: one open request per token
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'already_pending', message: 'This token already has a request waiting for review.' })
      throw e
    }
    return { request: { id, assetId: launch.asset_id.toString(), status: 'pending' } }
  })

  app.get('/verify/mine', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    const rows = await db
      .selectFrom('verify_requests')
      .select(['id', 'asset_id', 'launch_id', 'factory_app_id', 'project', 'status', 'review_note', 'created_at', 'reviewed_at'])
      .where('creator', '=', who)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute()
    const requests: VerifyView[] = rows.map((r) => ({
      id: r.id,
      assetId: r.asset_id.toString(),
      launchId: r.launch_id.toString(),
      factoryAppId: r.factory_app_id.toString(),
      project: r.project,
      status: r.status,
      reviewNote: r.review_note,
      createdAt: new Date(r.created_at).getTime(),
      reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).getTime() : null,
    }))
    return { requests }
  })

  app.get('/verified', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ assets: z.string().max(400) }).parse(req.query)
    const ids = q.assets.split(',').filter((s) => /^\d{1,20}$/.test(s)).slice(0, 30).map(BigInt)
    const set = await verifiedAssets(db, ids)
    reply.header('cache-control', 'public, max-age=60')
    return { verified: [...set] }
  })
}
