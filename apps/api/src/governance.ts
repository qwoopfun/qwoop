import type { Database, QwoopDb } from '@qwoop/db'
import {
  DAY_SECONDS,
  MAX_ACTIVE_PROPOSALS,
  PROPOSAL_DAYS,
  PROPOSAL_KINDS,
  PROPOSAL_RULES,
  type PowerLock,
  type ProposalKind,
  STANDARD_OPTIONS,
  type WalletPower,
  minUnlockAt,
  optionsProblem,
  proposalHash,
  snapshotHash,
  takeSnapshot,
  textProblem,
} from '@qwoop/market'
import algosdk from 'algosdk'
import { isCanonicalAddress } from './schemas.js'
import { type Kysely, sql } from 'kysely'
import { z } from 'zod'
import { cleanBody } from './routes/calls.js'
import { type RetryOptions, withRetry } from './startup.js'

/**
 * Governance helpers that touch the chain or the database (the rules themselves are pure, in
 * packages/market/src/governance.ts; the routes are in routes/governance.ts).
 */

/**
 * How far the indexer may trail the chain when a proposal opens, in rounds. The snapshot is the
 * indexer's last round: a lagging indexer would leave out locks already on chain (and a lock made in
 * the lag could not count where its owner expects it to). The indexer trails the tip on purpose by
 * QWOOP_TIP_LAG (2 rounds) and syncs every few seconds, so 20 rounds (about a minute at 2.8 s a round)
 * only refuses a reader that has really stopped or fallen behind. /v1/status reports the same lag
 * (lagRounds, chain round minus indexed round).
 */
export const GOV_MAX_INDEXER_LAG_ROUNDS = 20n

/**
 * The snapshot rows written per INSERT. A proposal's wallets are written in chunks of this size, all
 * in the transaction that writes the proposal: one statement per chunk keeps each under Postgres'
 * 65,535 bind parameters (5 per row) and its memory small, however many wallets lock $QWOOP.
 */
export const SNAPSHOT_INSERT_BATCH = 500

/** The asset fields the startup check reads (algod's GET /v2/assets/:id). */
type AssetReader = Pick<algosdk.Algodv2, 'getAssetByID'>

/**
 * The vote token as the start reads it, once: its total supply (base units; an ASA's total never
 * changes, so 1% of it is fixed) and why governance must stay off for it, or null when it may run.
 *
 * A clawback address can take tokens out of any account, QwoopLocker's included: the locks would stay
 * recorded (and keep their vote power) with no tokens behind them, and the same tokens could be
 * locked again for more power. On Algorand a clawback address that is empty stays empty for good
 * (an asset's manager can only change an address that is set), so checking it at start is enough.
 * $QWOOP (3802719869) has none: no manager, no freeze, no clawback.
 *
 * A node that cannot be read after the retries throws: the API does not start blind.
 */
export async function governanceStartupCheck(algod: AssetReader, assetId: bigint, retry?: RetryOptions): Promise<{ offReason: string | null; supply: bigint }> {
  let clawback: string | undefined
  let total: unknown
  try {
    const a = await withRetry(() => algod.getAssetByID(assetId).do(), retry)
    clawback = a.params?.clawback?.toString()
    total = a.params?.total
  } catch (e) {
    throw new Error(`governance token ${assetId} (QWOOP_ASSET_ID) could not be read from the node: ${(e as Error).message}`)
  }
  const supply = typeof total === 'bigint' ? total : typeof total === 'number' && Number.isSafeInteger(total) ? BigInt(total) : -1n
  if (supply <= 0n) throw new Error(`governance token ${assetId} (QWOOP_ASSET_ID): the node gave no total supply`)
  if (clawback !== undefined && clawback !== '' && clawback !== algosdk.ALGORAND_ZERO_ADDRESS_STRING) {
    return { offReason: `governance token ${assetId} has a clawback address (${clawback}): locked tokens could be taken back and still vote, so voting stays off`, supply }
  }
  return { offReason: null, supply }
}

/**
 * The team's wallets (QWOOP_GOV_TEAM, comma-separated; empty: no team wallet): their proposals open
 * directly, everyone else's wait for review (Lucian, 17 Dec). A malformed address stops the start.
 */
export function parseGovTeam(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '')
  for (const a of list) if (!isCanonicalAddress(a)) throw new Error(`QWOOP_GOV_TEAM: "${a}" is not an Algorand address`)
  return [...new Set(list)]
}

/** The algod calls the snapshot clock makes. */
export type ChainReader = Pick<algosdk.Algodv2, 'status' | 'block'>

export type SnapshotClock =
  | { ok: true; round: bigint; at: number; lag: bigint }
  | { ok: false; reason: 'not_started' | 'indexer_behind' | 'node_unreachable'; lag?: bigint }

/**
 * The round and time a proposal opening now is snapshotted at, from the chain, never the server's
 * clock: the round is the indexer's last one (every lock in the database was made by it), the time is
 * that round's block timestamp (what each lock's created_at is measured in). Refused while the indexer
 * trails the node by more than `maxLag` rounds, and when the node cannot be read.
 */
export async function snapshotClock(db: QwoopDb, algod: ChainReader, maxLag: bigint = GOV_MAX_INDEXER_LAG_ROUNDS): Promise<SnapshotClock> {
  const state = await db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst()
  const round = state?.last_round ?? 0n
  if (round <= 0n) return { ok: false, reason: 'not_started' }
  let tip: bigint
  try {
    tip = BigInt((await algod.status().do()).lastRound)
  } catch {
    return { ok: false, reason: 'node_unreachable' }
  }
  const lag = tip > round ? tip - round : 0n
  if (lag > maxLag) return { ok: false, reason: 'indexer_behind', lag }
  let at: number
  try {
    at = Number((await algod.block(round).headerOnly(true).do()).block.header.timestamp)
  } catch {
    return { ok: false, reason: 'node_unreachable' }
  }
  if (!Number.isSafeInteger(at) || at <= 0) return { ok: false, reason: 'node_unreachable' }
  return { ok: true, round, at, lag }
}

const secs = (d: Date) => Math.floor(d.getTime() / 1000)

/**
 * The locks of `assetId` in `lockerAppId` that a snapshot at `round` sees, among those still locked
 * at `minUnlockAt` (the proposal's end, or 30 days past it for a critical one): made by that round,
 * and not withdrawn by it (withdrawn_at is null or withdraw_round > round). A lock withdrawn after the
 * round still counts, so a recount of a past
 * snapshot gives what the proposal opened with. lockedAt is the lock's creation (an extension keeps
 * it); unlockAt is the unlock time the indexer holds now. The weights (time left, warm-up) are applied
 * by takeSnapshot in packages/market.
 */
export async function snapshotLocks(db: QwoopDb, q: { lockerAppId: bigint; assetId: bigint; round: bigint; minUnlockAt: number; owner?: string }): Promise<PowerLock[]> {
  let sel = db
    .selectFrom('locks')
    .select(['lock_id', 'owner', 'amount', 'created_at', 'unlock_at'])
    .where('locker_app_id', '=', q.lockerAppId)
    .where('asset_id', '=', q.assetId)
    .where('lock_round', '<=', q.round)
    .where((eb) => eb.or([eb('withdrawn_at', 'is', null), eb('withdraw_round', '>', q.round)]))
    .where('unlock_at', '>=', new Date(q.minUnlockAt * 1000))
  if (q.owner !== undefined) sel = sel.where('owner', '=', q.owner)
  const rows = await sel.execute()
  return rows.map((r) => ({
    lockId: r.lock_id,
    owner: r.owner,
    amount: BigInt(r.amount),
    lockedAt: secs(r.created_at),
    unlockAt: secs(r.unlock_at),
    // withdrawn after the snapshot's round: still locked as far as the snapshot is concerned
    withdrawnAt: null,
  }))
}

/** The JSON shape of a lock behind a wallet's power, as stored in proposal_power.locks. */
export interface StoredLock {
  lockId: string
  amount: string
  lockedAt: number
  unlockAt: number
  durationPpm: number
  warmupPpm: number
  power: string
}

export const storedLock = (l: WalletPower['locks'][number]): StoredLock => ({
  lockId: l.lockId.toString(),
  amount: l.amount.toString(),
  lockedAt: l.lockedAt,
  unlockAt: l.unlockAt,
  durationPpm: l.durationPpm,
  warmupPpm: l.warmupPpm,
  power: l.power.toString(),
})

/**
 * Writes a proposal's snapshot (every wallet's power) in chunks of `batch` rows, on `tx`: the caller's
 * transaction, the one that writes the proposal, so a failed chunk leaves nothing behind. Returns the
 * number of INSERT statements run.
 */
export async function insertSnapshotPower(tx: Kysely<Database>, proposalId: bigint, wallets: readonly WalletPower[], batch: number = SNAPSHOT_INSERT_BATCH): Promise<number> {
  if (!Number.isInteger(batch) || batch < 1) throw new Error('batch is a whole number above 0')
  let statements = 0
  for (let i = 0; i < wallets.length; i += batch) {
    await tx
      .insertInto('proposal_power')
      .values(
        wallets.slice(i, i + batch).map((w) => ({
          proposal_id: proposalId,
          owner: w.owner,
          power: w.power.toString(),
          locks: JSON.stringify(w.locks.map(storedLock)),
        })),
      )
      .execute()
    statements++
  }
  return statements
}

/** The locker and the token a governance action is about: one configured vote token ($QWOOP), 17 Dec. */
export interface GovScope {
  lockerAppId: bigint
  assetId: bigint
}

/** A proposal as written: cleaned text, the ballot for its kind, and its length in days. */
export interface ProposalInput {
  kind: ProposalKind
  title: string
  body: string
  options: string[]
  days: number
}

const proposalBody = z.object({
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(4_000),
  // a poll's own options; standard and critical proposals always have For / Against / Abstain
  options: z.array(z.string().max(200)).min(1).max(10).optional(),
  days: z.number().int().min(PROPOSAL_DAYS.min).max(PROPOSAL_DAYS.max),
})

/**
 * A proposal's fields checked and cleaned, or what is wrong in plain words: the same rules for the
 * POST route and the team's command (scripts/gov-review.ts).
 */
export function proposalInput(raw: unknown): { ok: true; value: ProposalInput } | { ok: false; message: string } {
  const parsed = proposalBody.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, message: `A proposal needs a kind (poll, standard or critical), a title, a description and a length of ${PROPOSAL_DAYS.min} to ${PROPOSAL_DAYS.max} days; a poll needs 2 to 5 options.` }
  }
  const b = parsed.data
  const title = cleanBody(b.title).replace(/\n/g, ' ')
  const body = cleanBody(b.body)
  const options = b.kind === 'poll' ? (b.options ?? []).map((o) => cleanBody(o).replace(/\n/g, ' ')) : [...STANDARD_OPTIONS]
  if (title.length < 4 || title.length > 100) return { ok: false, message: 'The title is 4 to 100 characters.' }
  if (body.length < 1 || body.length > 2_000) return { ok: false, message: 'The description is up to 2,000 characters.' }
  const bad = optionsProblem(options) ?? textProblem(`${title}\n${body}`) ?? options.map((o) => (/\p{L}|\p{N}/u.test(o) ? null : 'Each option needs a word or a number.')).find((x) => x !== null) ?? null
  if (bad !== null) return { ok: false, message: bad }
  return { ok: true, value: { kind: b.kind, title, body, options, days: b.days } }
}

/** Whether `author` posted a proposal or submitted one for review in the last 24 hours: one a day. */
export async function postedToday(db: QwoopDb, author: string): Promise<boolean> {
  const since = new Date(Date.now() - DAY_SECONDS * 1000)
  const [p, r] = await Promise.all([
    db.selectFrom('proposals').select('id').where('author', '=', author).where('created_at', '>', since).executeTakeFirst(),
    db.selectFrom('proposal_requests').select('id').where('author', '=', author).where('created_at', '>', since).executeTakeFirst(),
  ])
  return p !== undefined || r !== undefined
}

/**
 * The raw amount `owner` has locked that a snapshot at `round` sees and that stays locked until
 * `minUnlock` (the vote's end, or 30 days past it for a critical one): the same locks the snapshot
 * counts, without the time-left or warm-up weights. What the 1% rule measures.
 */
export async function lockedPastEnd(db: QwoopDb, scope: GovScope, owner: string, round: bigint, minUnlock: number): Promise<bigint> {
  const locks = await snapshotLocks(db, { ...scope, round, minUnlockAt: minUnlock, owner })
  return locks.reduce((a, l) => a + l.amount, 0n)
}

/** Base units as whole tokens of 6 decimals, for messages: 10000000000000 -> "10,000,000". */
export const tokens = (base: bigint) => (base / 1_000_000n).toLocaleString('en-US')

/** The advisory lock key that serialises opening proposals (the open-proposal limit). */
const GOV_PROPOSAL_LOCK = 7_301_000_032n

/** Thrown inside the opening transaction when the token already has MAX_ACTIVE_PROPOSALS open. */
class TooManyOpen extends Error {}

export type OpenFailure = { ok: false; status: number; error: string; message: string; locked?: bigint }
export type OpenResult =
  | { ok: true; id: bigint; kind: ProposalKind; endsAt: number; snapshotRound: bigint; snapshotAt: number; wallets: number; hash: string }
  | OpenFailure

/** The proposals of the governed token open now (not hidden). Requests waiting for review never count. */
export const openCount = async (q: Pick<QwoopDb, 'selectFrom'>, assetId: bigint): Promise<number> =>
  (await q.selectFrom('proposals').select(sql<number>`count(*)::int`.as('n')).where('asset_id', '=', assetId).where('hidden_at', 'is', null).where('ends_at', '>', new Date()).executeTakeFirstOrThrow()).n

const tooMany = (): OpenFailure => ({
  ok: false,
  status: 409,
  error: 'too_many_open',
  message: `This token already has ${MAX_ACTIVE_PROPOSALS} open proposals, the most at a time. A new one can open when one of them ends.`,
})

/** Why no snapshot can be taken now, as the reply says it. */
export function clockFailure(clock: Extract<SnapshotClock, { ok: false }>): OpenFailure {
  const message =
    clock.reason === 'indexer_behind'
      ? `The chain reader is ${clock.lag} rounds behind the chain, so a snapshot now would miss recent locks. Try again in a minute.`
      : clock.reason === 'node_unreachable'
        ? 'Could not read the chain right now. Try again in a minute.'
        : 'The chain reader is catching up. Try again in a minute.'
  return { ok: false, status: 503, error: clock.reason === 'indexer_behind' ? 'indexer_behind' : 'busy', message }
}

/**
 * Opens a proposal now: the snapshot is the indexed round and its block time (never this server's
 * clock), the vote ends `days` later, and the proposal, its hash and every wallet's power are written in
 * one transaction, under the open-proposal limit. Used for a team proposal (the route or the command)
 * and for an approved request.
 *
 * `requireLocked`: the author must still have at least this much locked past the end, in the very
 * locks of this snapshot (the 1% rule, checked again at the approval). `inTx` runs in the opening
 * transaction with the new id (the approval writes its decision there, so both happen or neither).
 */
export async function openProposal(
  db: QwoopDb,
  algod: ChainReader,
  scope: GovScope,
  author: string,
  input: ProposalInput,
  opts: { requireLocked?: bigint; inTx?: (tx: Kysely<Database>, id: bigint) => Promise<void> } = {},
): Promise<OpenResult> {
  if ((await openCount(db, scope.assetId)) >= MAX_ACTIVE_PROPOSALS) return tooMany()
  const clock = await snapshotClock(db, algod)
  if (!clock.ok) return clockFailure(clock)
  const round = clock.round
  const now = clock.at
  const endsAt = now + input.days * DAY_SECONDS
  const locks = await snapshotLocks(db, { ...scope, round, minUnlockAt: minUnlockAt(input.kind, endsAt) })
  if (opts.requireLocked !== undefined) {
    const locked = locks.filter((l) => l.owner === author).reduce((a, l) => a + l.amount, 0n)
    if (locked < opts.requireLocked) {
      return {
        ok: false,
        status: 403,
        error: 'not_enough_locked',
        message: `The author has ${tokens(locked)} locked past the end of a vote opening now, under the ${tokens(opts.requireLocked)} (1% of the supply) a proposal from outside the team needs.`,
        locked,
      }
    }
  }
  const s = takeSnapshot(locks, now, endsAt, input.kind)
  const rules = PROPOSAL_RULES[input.kind]
  const sHash = snapshotHash(s.wallets)
  const hash = proposalHash({
    ...scope,
    author,
    kind: input.kind,
    quorumBps: rules.quorumBps,
    passBps: rules.passBps,
    title: input.title,
    body: input.body,
    options: input.options,
    snapshotRound: round,
    snapshotAt: now,
    endsAt,
    totalPower: s.totalPower,
    snapshotHash: sHash,
  })
  let id: bigint
  try {
    id = await db.transaction().execute(async (tx) => {
      // one proposal opens at a time, so two cannot both pass the open-proposal limit
      await sql`select pg_advisory_xact_lock(${GOV_PROPOSAL_LOCK})`.execute(tx)
      if ((await openCount(tx, scope.assetId)) >= MAX_ACTIVE_PROPOSALS) throw new TooManyOpen()
      const p = await tx
        .insertInto('proposals')
        .values({
          locker_app_id: scope.lockerAppId,
          asset_id: scope.assetId,
          author,
          kind: input.kind,
          quorum_bps: rules.quorumBps,
          pass_bps: rules.passBps,
          title: input.title,
          body: input.body,
          options: input.options,
          snapshot_round: round,
          snapshot_at: new Date(now * 1000),
          ends_at: new Date(endsAt * 1000),
          snapshot_hash: sHash,
          content_hash: hash,
          total_power: s.totalPower.toString(),
          hidden_at: null,
          hidden_reason: null,
          outcome_note: null,
          outcome_txid: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      // in chunks, in this transaction: a failed chunk leaves no proposal and no partial snapshot
      await insertSnapshotPower(tx, p.id, s.wallets)
      await opts.inTx?.(tx, p.id)
      return p.id
    })
  } catch (e) {
    if (e instanceof TooManyOpen) return tooMany()
    throw e
  }
  return { ok: true, id, kind: input.kind, endsAt, snapshotRound: round, snapshotAt: now, wallets: s.wallets.length, hash }
}

/** A request for review as its author (and the review command) sees it. */
export interface RequestView {
  id: string
  author: string
  kind: ProposalKind
  title: string
  body: string
  options: string[]
  days: number
  locked: string
  status: 'pending' | 'approved' | 'rejected'
  rejectReason: string | null
  /** The proposal the approval opened. */
  proposalId: string | null
  createdAt: number
  reviewedAt: number | null
}

const requestCols = ['id', 'author', 'kind', 'title', 'body', 'options', 'days', 'locked', 'status', 'reject_reason', 'proposal_id', 'created_at', 'reviewed_at'] as const
type RequestRow = {
  id: bigint
  author: string
  kind: ProposalKind
  title: string
  body: string
  options: string[]
  days: number
  locked: string
  status: 'pending' | 'approved' | 'rejected'
  reject_reason: string | null
  proposal_id: bigint | null
  created_at: Date
  reviewed_at: Date | null
}
const requestView = (r: RequestRow): RequestView => ({
  id: r.id.toString(),
  author: r.author,
  kind: r.kind,
  title: r.title,
  body: r.body,
  options: r.options,
  days: r.days,
  locked: r.locked,
  status: r.status,
  rejectReason: r.reject_reason,
  proposalId: r.proposal_id?.toString() ?? null,
  createdAt: Math.floor(r.created_at.getTime() / 1000),
  reviewedAt: r.reviewed_at === null ? null : Math.floor(r.reviewed_at.getTime() / 1000),
})

/** Writes a request for review (pending, no snapshot). Returns its id. */
export async function submitRequest(db: QwoopDb, scope: GovScope, author: string, input: ProposalInput, locked: bigint): Promise<bigint> {
  const r = await db
    .insertInto('proposal_requests')
    .values({ locker_app_id: scope.lockerAppId, asset_id: scope.assetId, author, kind: input.kind, title: input.title, body: input.body, options: input.options, days: input.days, locked: locked.toString(), reject_reason: null, proposal_id: null, reviewed_at: null })
    .returning('id')
    .executeTakeFirstOrThrow()
  return r.id
}

/** A wallet's own requests, newest first: only its author ever sees them (with the session). */
export async function requestsOf(db: QwoopDb, scope: GovScope, author: string, limit = 20): Promise<RequestView[]> {
  const rows = await db.selectFrom('proposal_requests').select([...requestCols]).where('asset_id', '=', scope.assetId).where('author', '=', author).orderBy('created_at', 'desc').limit(limit).execute()
  return rows.map(requestView)
}

/** The requests waiting for review, oldest first (the review command's list). */
export async function pendingRequests(db: QwoopDb, scope: GovScope): Promise<RequestView[]> {
  const rows = await db.selectFrom('proposal_requests').select([...requestCols]).where('asset_id', '=', scope.assetId).where('status', '=', 'pending').orderBy('created_at', 'asc').execute()
  return rows.map(requestView)
}

/** One request, whatever its status, or undefined. */
export async function requestById(db: QwoopDb, scope: GovScope, id: bigint): Promise<RequestView | undefined> {
  const r = await db.selectFrom('proposal_requests').select([...requestCols]).where('asset_id', '=', scope.assetId).where('id', '=', id).executeTakeFirst()
  return r === undefined ? undefined : requestView(r)
}

/** The reason a request is not pending (or does not exist), or null when it is. */
const notPending = (r: RequestView | undefined, id: bigint): OpenFailure | null =>
  r === undefined
    ? { ok: false, status: 404, error: 'not_found', message: `No request ${id} for this token.` }
    : r.status !== 'pending'
      ? { ok: false, status: 409, error: 'not_pending', message: `Request ${id} was already ${r.status}.` }
      : null

/**
 * Approves a request: its vote opens now (starts at the approval, ends `days` later), with the snapshot
 * taken now exactly as for a team proposal, and only while the author still has `minLocked` locked
 * past that end in the snapshot's own locks (refused otherwise, the request stays pending). The
 * request's decision is written in the same transaction as the proposal.
 */
export async function approveRequest(db: QwoopDb, algod: ChainReader, scope: GovScope, id: bigint, minLocked: bigint): Promise<OpenResult> {
  const r = await requestById(db, scope, id)
  const bad = notPending(r, id)
  if (bad !== null || r === undefined) return bad ?? { ok: false, status: 404, error: 'not_found', message: `No request ${id}.` }
  return openProposal(
    db,
    algod,
    scope,
    r.author,
    { kind: r.kind, title: r.title, body: r.body, options: r.options, days: r.days },
    {
      requireLocked: minLocked,
      inTx: async (tx, proposalId) => {
        const u = await tx
          .updateTable('proposal_requests')
          .set({ status: 'approved', proposal_id: proposalId, reviewed_at: new Date() })
          .where('id', '=', id)
          .where('status', '=', 'pending')
          .executeTakeFirst()
        // decided by someone else in the meantime: nothing opens
        if (u.numUpdatedRows !== 1n) throw new Error(`request ${id} is no longer pending`)
      },
    },
  )
}

/** Rejects a pending request with a short reason (1 to 300 characters) its author sees. */
export async function rejectRequest(db: QwoopDb, scope: GovScope, id: bigint, reason: string): Promise<{ ok: true } | OpenFailure> {
  const why = cleanBody(reason).replace(/\n/g, ' ')
  if (why.length < 1 || why.length > 300) return { ok: false, status: 400, error: 'bad_request', message: 'The reason is 1 to 300 characters.' }
  const bad = notPending(await requestById(db, scope, id), id)
  if (bad !== null) return bad
  const u = await db
    .updateTable('proposal_requests')
    .set({ status: 'rejected', reject_reason: why, reviewed_at: new Date() })
    .where('id', '=', id)
    .where('asset_id', '=', scope.assetId)
    .where('status', '=', 'pending')
    .executeTakeFirst()
  if (u.numUpdatedRows !== 1n) return { ok: false, status: 409, error: 'not_pending', message: `Request ${id} was decided in the meantime.` }
  return { ok: true }
}
