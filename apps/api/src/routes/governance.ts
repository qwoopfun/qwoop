import {
  DAY_SECONDS,
  MAX_ACTIVE_PROPOSALS,
  POWER_FULL_REMAINING_SECONDS,
  POWER_MIN_REMAINING_SECONDS,
  PROPOSAL_DAYS,
  PROPOSAL_KINDS,
  PROPOSAL_MIN_LOCKED_BPS,
  PROPOSAL_OPTIONS,
  PROPOSAL_RULES,
  type ProposalKind,
  STANDARD_OPTIONS,
  VOTE_CLOCK_SKEW_SECONDS,
  WARMUP_FULL_AGE_SECONDS,
  WARMUP_MIN_AGE_SECONDS,
  minUnlockAt,
  proposalHash,
  proposalMinLocked,
  proposalOutcome,
  takeSnapshot,
  tally,
  transparency,
  voteNote,
} from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { type InsertResult, sql } from 'kysely'
import { z } from 'zod'
import {
  type GovScope,
  type StoredLock,
  clockFailure,
  lockedPastEnd,
  openProposal,
  postedToday,
  proposalInput,
  requestsOf,
  snapshotClock,
  snapshotLocks,
  submitRequest,
  tokens,
} from '../governance.js'
import { sessionAddress } from '../session.js'
import { VOTE_SIGNED_TXN_MAX_CHARS, accountSigner, publicSignedTxn, signFeeOk, signatureCheck } from '../signature.js'
import { address } from './public.js'

/**
 * Governance (plan of 9 Dec), only for $QWOOP for now (17 Dec): the one
 * vote token is QWOOP_ASSET_ID, and no route takes another. $QWOOP locked in QwoopLocker gives vote
 * power; every wallet with power at a proposal's snapshot votes on it.
 *
 * Who posts (17 Dec): a team wallet (QWOOP_GOV_TEAM) posts a proposal that opens at once, with its
 * snapshot. Anyone else submits one for review, and only with at least 1% of the token's supply
 * (PROPOSAL_MIN_LOCKED_BPS) locked past the vote's end (the raw amount, not the weighted power). It waits
 * in a queue nobody else sees, with no snapshot, until the team approves it (the vote starts then, with
 * the snapshot taken at the approval, and the 1% is checked again) or rejects it with a reason the author
 * sees: apps/api/scripts/gov-review.ts. A request never counts toward the open-proposal limit or a result.
 *
 * GET  /v1/governance/config               the rules (power curve, warm-up, kinds and thresholds, who posts), or { enabled: false }
 * GET  /v1/governance/power/:address       a wallet's power if a proposal opened now (?days=, default 7; ?kind=, default standard),
 *                                          its locked amount past that end and whether it may post or submit
 * GET  /v1/proposals                       the proposals, newest first, with their results (never a request for review)
 * GET  /v1/proposals/mine                  (session) the wallet's own submitted requests: pending, approved or rejected with the reason
 * GET  /v1/proposals/:id                   one proposal, its result and its transparency card
 * GET  /v1/proposals/:id/snapshot          every wallet's power at the snapshot, with the locks behind it
 * GET  /v1/proposals/:id/votes             every vote with its signed transaction, to recount
 * POST /v1/proposals                       (session) a team wallet's proposal opens now (at most MAX_ACTIVE_PROPOSALS open);
 *                                          anyone else's, with 1% of the supply locked, waits for review (202)
 * POST /v1/proposals/:id/vote/txn          the vote transaction to sign: 0 ALGO to oneself, fee 0, never sent
 * POST /v1/proposals/:id/vote              the signed vote (ed25519 or Falcon, rekeyed or not); a later vote replaces the wallet's earlier one
 *
 * A vote is a signature, not a transaction: nothing is sent and nothing is paid. The snapshot and every
 * signed vote are public, so anyone can recount a proposal from the chain.
 *
 * What a vote signs (Neon review, 16 Dec): the note names the proposal's hash (proposalHash in
 * packages/market), which covers its kind and thresholds, text, options, times and snapshot. The hash is written
 * with the proposal and checked again from the row before every vote; the database refuses any change
 * to a proposal or its snapshot (migration 0033), and a vote signed outside the snapshot..end window.
 * The snapshot is the indexer's round and that block's time, never this server's clock, and a proposal
 * does not open while the indexer trails the chain (src/governance.ts).
 *
 * There is no per-wallet cap (removed 16 Dec): voting is permissionless with no KYC, so nobody can stop
 * a holder from splitting across wallets. Power is capital × time (and splitting never adds any); the
 * protections are the warm-up, the quorum and majority per kind, and the transparency card.
 */

const idParam = z.object({ id: z.coerce.bigint().min(1n).max(2n ** 62n) })

const kind = z.enum(PROPOSAL_KINDS)

const voteTxnBody = z.object({ address, option: z.number().int().min(0).max(4) })
// a Falcon vote carries a ~1,280-byte signature and its 1,793-byte key (src/signature.ts)
const voteBody = z.object({ address, option: z.number().int().min(0).max(4), at: z.number().int().min(1).max(2 ** 40), signedTxn: z.string().min(10).max(VOTE_SIGNED_TXN_MAX_CHARS) })

const secs = (d: Date) => Math.floor(d.getTime() / 1000)

export const governanceRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const lockerAppId = config.lockerAppId
  // the one vote token: $QWOOP (17 Dec); every proposal and every read is about it
  const assetId = config.qwoopAssetId
  // off as well when the start found a clawback on the vote token (src/governance.ts, governanceStartupCheck)
  const enabled = lockerAppId !== undefined && assetId !== undefined && config.governanceOffReason === undefined
  const team = new Set(config.govTeam ?? [])
  // what a wallet outside the team needs locked to submit a proposal: 1% of the token's total supply
  // (read at start), or the testnet rehearsal's lower amount; unknown: only the team posts
  const minLocked = config.proposalMinLocked ?? (config.governanceSupply !== undefined ? proposalMinLocked(config.governanceSupply) : undefined)

  const scope = (): GovScope => ({ lockerAppId: lockerAppId as bigint, assetId: assetId as bigint })

  const cache = (reply: FastifyReply, s: number) => reply.header('cache-control', `public, max-age=${s}`)
  const off = (reply: FastifyReply) => {
    cache(reply, 60)
    return { enabled: false }
  }

  /** The round the indexer has read up to: every lock in the database was made by it. */
  const indexedRound = async (): Promise<bigint> =>
    (await db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst())?.last_round ?? 0n

  /** The columns that define a proposal: proposalHash's input. */
  type ContentRow = {
    locker_app_id: bigint
    asset_id: bigint
    author: string
    kind: ProposalKind
    quorum_bps: number
    pass_bps: number | null
    title: string
    body: string
    options: string[]
    snapshot_round: bigint
    snapshot_at: Date
    ends_at: Date
    total_power: string
    snapshot_hash: string | null
    content_hash: string | null
  }

  /**
   * The proposal's hash recomputed from its row, when it matches the stored one; null for a proposal
   * from before the current hash format or one whose row no longer matches what the votes signed.
   */
  const verifiedHash = (p: ContentRow): string | null => {
    if (p.content_hash === null || p.snapshot_hash === null) return null
    const h = proposalHash({
      lockerAppId: p.locker_app_id,
      assetId: p.asset_id,
      author: p.author,
      kind: p.kind,
      quorumBps: p.quorum_bps,
      passBps: p.pass_bps,
      title: p.title,
      body: p.body,
      options: p.options,
      snapshotRound: p.snapshot_round,
      snapshotAt: secs(p.snapshot_at),
      endsAt: secs(p.ends_at),
      totalPower: BigInt(p.total_power),
      snapshotHash: p.snapshot_hash,
    })
    return h === p.content_hash ? h : null
  }

  const results = async (ids: bigint[]) => {
    if (ids.length === 0) return new Map<string, { option: number; power: string; votes: number }[]>()
    const rows = await db
      .selectFrom('proposal_votes')
      .select(['proposal_id', 'option', sql<string>`sum(power)::text`.as('power'), sql<number>`count(*)::int`.as('votes')])
      .where('proposal_id', 'in', ids)
      .groupBy(['proposal_id', 'option'])
      .execute()
    const by = new Map<string, { option: number; power: string; votes: number }[]>()
    for (const r of rows) {
      const k = r.proposal_id.toString()
      by.set(k, [...(by.get(k) ?? []), { option: r.option, power: r.power, votes: r.votes }])
    }
    return by
  }

  const view = (p: ContentRow & {
    id: bigint
    created_at: Date
    outcome_note: string | null
    outcome_txid: string | null
  }, res: { option: number; power: string; votes: number }[] | undefined) => {
    const perOption = tally(p.options.length, (res ?? []).map((r) => ({ option: r.option, power: BigInt(r.power) })))
    const votes = Array.from({ length: p.options.length }, (_, i) => (res ?? []).find((r) => r.option === i)?.votes ?? 0)
    const now = Date.now()
    const endsAt = secs(p.ends_at)
    const r = proposalOutcome({ kind: p.kind, quorumBps: p.quorum_bps, passBps: p.pass_bps, endsAt, totalPower: BigInt(p.total_power) }, perOption)
    const open = p.ends_at.getTime() > now
    return {
      id: p.id.toString(),
      author: p.author,
      kind: p.kind,
      quorumBps: p.quorum_bps,
      passBps: p.pass_bps,
      title: p.title,
      body: p.body,
      options: p.options.map((label, i) => ({ label, power: perOption[i]!.toString(), votes: votes[i]! })),
      snapshotRound: p.snapshot_round.toString(),
      snapshotAt: secs(p.snapshot_at),
      endsAt,
      // the unlock time a lock needed to count: the end, or 30 days past it for a critical proposal
      minUnlockAt: minUnlockAt(p.kind, endsAt),
      open,
      totalPower: p.total_power,
      lockerAppId: p.locker_app_id.toString(),
      assetId: p.asset_id.toString(),
      snapshotHash: p.snapshot_hash,
      // what a vote signs; the site recomputes it from what it shows before asking the wallet
      hash: p.content_hash,
      votedPower: r.votedPower.toString(),
      // the result so far (final once the vote has ended); governance is advisory, nothing is enforced on chain
      result: {
        final: !open,
        status: r.status,
        winner: r.winner,
        quorumReached: r.quorumReached,
        turnoutBps: r.turnoutBps,
        forBps: r.forBps,
        implementNotBefore: r.implementNotBefore,
      },
      createdAt: secs(p.created_at),
      outcome: p.outcome_note === null && p.outcome_txid === null ? null : { note: p.outcome_note, txid: p.outcome_txid },
    }
  }

  /** The transparency card of one proposal, from its votes and the snapshot's locks behind them. */
  const card = async (id: bigint, optionCount: number, snapshotAt: number) => {
    const [eligible, rows] = await Promise.all([
      db.selectFrom('proposal_power').select(sql<number>`count(*)::int`.as('n')).where('proposal_id', '=', id).executeTakeFirstOrThrow(),
      db
        .selectFrom('proposal_votes as v')
        .innerJoin('proposal_power as w', (j) => j.onRef('w.proposal_id', '=', 'v.proposal_id').onRef('w.owner', '=', 'v.voter'))
        .select(['v.option', 'v.power', 'w.locks'])
        .where('v.proposal_id', '=', id)
        .execute(),
    ])
    const t = transparency(
      optionCount,
      snapshotAt,
      eligible.n,
      rows.map((r) => ({ option: r.option, power: BigInt(r.power), locks: (r.locks as StoredLock[]).map((l) => ({ power: BigInt(l.power), unlockAt: l.unlockAt })) })),
    )
    return {
      eligibleWallets: t.eligibleWallets,
      voters: t.voters,
      votedPower: t.votedPower.toString(),
      top1Bps: t.top1Bps,
      top3Bps: t.top3Bps,
      nakamoto: t.nakamoto,
      options: t.options.map((o) => ({ power: o.power.toString(), wallets: o.wallets, avgLockDaysLeft: o.avgLockDaysLeft })),
    }
  }

  const contentCols = ['locker_app_id', 'asset_id', 'author', 'kind', 'quorum_bps', 'pass_bps', 'title', 'body', 'options', 'snapshot_round', 'snapshot_at', 'ends_at', 'total_power', 'snapshot_hash', 'content_hash'] as const
  const proposalCols = ['id', ...contentCols, 'created_at', 'outcome_note', 'outcome_txid'] as const

  const kindRules = (k: ProposalKind) => {
    const r = PROPOSAL_RULES[k]
    return {
      quorumBps: r.quorumBps,
      passBps: r.passBps,
      // standard: For must be more than passBps of For + Against; critical: at least passBps
      passStrict: r.passStrict,
      options: k === 'poll' ? PROPOSAL_OPTIONS : STANDARD_OPTIONS,
      lockDaysPastEnd: r.extraLockSeconds / DAY_SECONDS,
      coolingOffDays: r.coolingOffSeconds / DAY_SECONDS,
    }
  }

  app.get('/governance/config', async (_req, reply) => {
    if (!enabled) return off(reply)
    cache(reply, 300)
    return {
      enabled: true,
      lockerAppId: lockerAppId.toString(),
      assetId: assetId.toString(),
      // power = amount × clamp((days left - 30) / 330, 0, 1) × warm-up; no per-wallet cap
      power: {
        minDaysLeft: POWER_MIN_REMAINING_SECONDS / DAY_SECONDS,
        fullDaysLeft: POWER_FULL_REMAINING_SECONDS / DAY_SECONDS,
        warmupMinDays: WARMUP_MIN_AGE_SECONDS / DAY_SECONDS,
        warmupFullDays: WARMUP_FULL_AGE_SECONDS / DAY_SECONDS,
      },
      kinds: { poll: kindRules('poll'), standard: kindRules('standard'), critical: kindRules('critical') },
      maxActiveProposals: MAX_ACTIVE_PROPOSALS,
      // the team's proposals open directly; anyone else needs this much locked past the end, and a review
      proposals: {
        minLockedBps: PROPOSAL_MIN_LOCKED_BPS,
        minLocked: minLocked?.toString() ?? null,
        supply: config.governanceSupply?.toString() ?? null,
        review: true,
      },
      days: PROPOSAL_DAYS,
    }
  })

  app.get('/governance/power/:address', async (req, reply) => {
    if (!enabled) return off(reply)
    const { address: owner } = z.object({ address }).parse(req.params)
    const q = z.object({ days: z.coerce.number().int().min(PROPOSAL_DAYS.min).max(PROPOSAL_DAYS.max).default(7), kind: kind.default('standard') }).parse(req.query)
    const now = Math.floor(Date.now() / 1000)
    const endsAt = now + q.days * DAY_SECONDS
    const locks = await snapshotLocks(db, { lockerAppId, assetId, round: await indexedRound(), minUnlockAt: minUnlockAt(q.kind, endsAt), owner })
    const s = takeSnapshot(locks, now, endsAt, q.kind)
    const w = s.wallets[0]
    // the raw amount locked past that end (the 1% rule), not the weighted power
    const locked = locks.reduce((a, l) => a + l.amount, 0n)
    const isTeam = team.has(owner)
    cache(reply, 10)
    return {
      enabled: true,
      address: owner,
      days: q.days,
      kind: q.kind,
      power: (w?.power ?? 0n).toString(),
      locked: locked.toString(),
      team: isTeam,
      // a team wallet posts (the vote opens at once); anyone else submits for review with 1% locked
      canPropose: isTeam || (minLocked !== undefined && locked >= minLocked),
      locks: (w?.locks ?? []).map((l) => ({ lockId: l.lockId.toString(), amount: l.amount.toString(), lockedAt: l.lockedAt, unlockAt: l.unlockAt, durationPpm: l.durationPpm, warmupPpm: l.warmupPpm, power: l.power.toString() })),
    }
  })

  app.get('/proposals', async (req, reply) => {
    if (!enabled) return off(reply)
    const { state } = z.object({ state: z.enum(['all', 'open', 'closed']).default('all') }).parse(req.query)
    let q = db.selectFrom('proposals').select([...proposalCols]).where('hidden_at', 'is', null).where('asset_id', '=', assetId)
    if (state === 'open') q = q.where('ends_at', '>', new Date())
    if (state === 'closed') q = q.where('ends_at', '<=', new Date())
    const rows = await q.orderBy('created_at', 'desc').limit(100).execute()
    const res = await results(rows.map((r) => r.id))
    cache(reply, 10)
    return { enabled: true, proposals: rows.map((r) => view(r, res.get(r.id.toString()))) }
  })

  app.get('/proposals/:id', async (req, reply) => {
    if (!enabled) return off(reply)
    const { id } = idParam.parse(req.params)
    const p = await db.selectFrom('proposals').select([...proposalCols]).where('id', '=', id).where('hidden_at', 'is', null).executeTakeFirst()
    if (p === undefined) return reply.code(404).send({ error: 'not_found' })
    const [res, t] = await Promise.all([results([id]), card(id, p.options.length, secs(p.snapshot_at))])
    cache(reply, 5)
    return { enabled: true, proposal: { ...view(p, res.get(id.toString())), transparency: t } }
  })

  app.get('/proposals/:id/snapshot', async (req, reply) => {
    if (!enabled) return off(reply)
    const { id } = idParam.parse(req.params)
    const p = await db.selectFrom('proposals').select(['id', 'kind', 'snapshot_round', 'snapshot_at', 'ends_at', 'total_power', 'snapshot_hash', 'content_hash']).where('id', '=', id).where('hidden_at', 'is', null).executeTakeFirst()
    if (p === undefined) return reply.code(404).send({ error: 'not_found' })
    const rows = await db.selectFrom('proposal_power').select(['owner', 'power', 'locks']).where('proposal_id', '=', id).orderBy(sql`power::numeric`, 'desc').orderBy('owner').execute()
    cache(reply, 60)
    return {
      enabled: true,
      lockerAppId: lockerAppId.toString(),
      assetId: assetId.toString(),
      kind: p.kind,
      snapshotRound: p.snapshot_round.toString(),
      snapshotAt: secs(p.snapshot_at),
      endsAt: secs(p.ends_at),
      minUnlockAt: minUnlockAt(p.kind, secs(p.ends_at)),
      totalPower: p.total_power,
      // snapshotHash over the wallets below (address, power), and the proposal's hash over it all
      snapshotHash: p.snapshot_hash,
      hash: p.content_hash,
      wallets: rows.map((r) => ({ address: r.owner, power: r.power, locks: r.locks as StoredLock[] })),
    }
  })

  app.get('/proposals/:id/votes', async (req, reply) => {
    if (!enabled) return off(reply)
    const { id } = idParam.parse(req.params)
    const p = await db.selectFrom('proposals').select('id').where('id', '=', id).where('hidden_at', 'is', null).executeTakeFirst()
    if (p === undefined) return reply.code(404).send({ error: 'not_found' })
    // the indexer's round: behind the chain, never ahead, so a vote with a fee is shown late, never early
    const round = await indexedRound()
    const rows = await db.selectFrom('proposal_votes').select(['voter', 'option', 'power', 'signed_at', 'signer', 'signed_txn', 'updated_at']).where('proposal_id', '=', id).orderBy('updated_at', 'desc').execute()
    cache(reply, 10)
    return {
      enabled: true,
      votes: rows.map((r) => ({ voter: r.voter, option: r.option, power: r.power, at: Number(r.signed_at), signer: r.signer, signedTxn: publicSignedTxn(r.signed_txn, round) })),
    }
  })

  // a wallet's own requests for review: only its author sees them (no id route for others)
  app.get('/proposals/mine', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    if (!enabled) return off(reply)
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required', message: 'Sign in with your wallet to see your proposals.' })
    return { enabled: true, requests: await requestsOf(db, scope(), who) }
  })

  app.post('/proposals', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    if (!enabled) return reply.code(404).send({ error: 'governance_off', message: 'Voting is not live yet.' })
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required', message: 'Sign in with your wallet to post a proposal.' })
    // one token only: a proposal naming another asset is refused, never moved to $QWOOP
    const named = (req.body as { assetId?: unknown } | null)?.assetId
    if (named !== undefined && String(named) !== assetId.toString()) {
      return reply.code(400).send({ error: 'asset_not_governed', message: 'Proposals are only for $QWOOP for now.' })
    }
    const input = proposalInput(req.body)
    if (!input.ok) return reply.code(400).send({ error: 'bad_request', message: input.message })
    const b = input.value

    // one proposal per wallet per day, requests for review included
    if (await postedToday(db, who)) return reply.code(429).send({ error: 'one_per_day', message: 'One proposal per wallet per day.' })

    if (team.has(who)) {
      // the team's proposal opens now, with its snapshot (src/governance.ts, openProposal)
      const r = await openProposal(db, algorand.client.algod, scope(), who, b)
      if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message })
      return { status: 'open', id: r.id.toString(), kind: r.kind, endsAt: r.endsAt, snapshotRound: r.snapshotRound.toString(), snapshotAt: r.snapshotAt, wallets: r.wallets, hash: r.hash }
    }

    // anyone else: 1% of the supply locked past the end of a vote opening now, then the team's review
    if (minLocked === undefined) return reply.code(403).send({ error: 'team_only', message: 'Only the team posts proposals right now.' })
    const clock = await snapshotClock(db, algorand.client.algod)
    if (!clock.ok) {
      const f = clockFailure(clock)
      return reply.code(f.status).send({ error: f.error, message: f.message })
    }
    const endsAt = clock.at + b.days * DAY_SECONDS
    const locked = await lockedPastEnd(db, scope(), who, clock.round, minUnlockAt(b.kind, endsAt))
    if (locked < minLocked) {
      return reply.code(403).send({
        error: 'not_enough_locked',
        message: `Proposals come from the team. To submit one for review, lock at least ${tokens(minLocked)} $QWOOP (1% of the supply) in QwoopLocker until after the vote would end${b.kind === 'critical' ? ', plus 30 days for a critical one' : ''}. This wallet has ${tokens(locked)} locked that long.`,
        locked: locked.toString(),
        minLocked: minLocked.toString(),
      })
    }
    const id = await submitRequest(db, scope(), who, b, locked)
    return reply.code(202).send({ status: 'pending', requestId: id.toString(), kind: b.kind, days: b.days })
  })

  /** An open proposal, its verified hash and the wallet's power in it, or the reply to send. */
  const ballot = async (id: bigint, voter: string, option: number, reply: FastifyReply) => {
    const p = await db.selectFrom('proposals').select(['id', ...contentCols]).where('id', '=', id).where('hidden_at', 'is', null).executeTakeFirst()
    if (p === undefined) return reply.code(404).send({ error: 'not_found', message: "This proposal doesn't exist or was taken down." })
    if (p.ends_at.getTime() <= Date.now()) return reply.code(410).send({ error: 'closed', message: 'This vote has ended.' })
    // the row must still be what the earlier votes signed: a proposal changed under its votes takes no more
    const hash = verifiedHash(p)
    if (hash === null) return reply.code(409).send({ error: 'proposal_changed', message: 'This proposal no longer matches what was voted on, so it takes no votes.' })
    if (option >= p.options.length) return reply.code(400).send({ error: 'bad_request', message: 'That option is not on the ballot.' })
    const pw = await db.selectFrom('proposal_power').select('power').where('proposal_id', '=', id).where('owner', '=', voter).executeTakeFirst()
    if (pw === undefined) return reply.code(403).send({ error: 'no_power', message: 'This wallet had no vote power in this proposal\'s snapshot: no QWOOP locked at least a day before it opened and past the end of the vote.' })
    return { label: p.options[option]!, power: pw.power, hash, snapshotAt: secs(p.snapshot_at), endsAt: secs(p.ends_at) }
  }

  app.post('/proposals/:id/vote/txn', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    if (!enabled) return reply.code(404).send({ error: 'governance_off' })
    const { id } = idParam.parse(req.params)
    const parsed = voteTxnBody.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', message: 'The vote needs a wallet address and an option.' })
    const b = parsed.data
    const ok = await ballot(id, b.address, b.option, reply)
    if (!('label' in ok)) return ok
    const at = Math.floor(Date.now() / 1000)
    if (at >= ok.endsAt || at < ok.snapshotAt) return reply.code(410).send({ error: 'closed', message: 'This vote has ended.' })
    const note = voteNote(config.domain, id, b.option, ok.label, b.address, at, ok.hash)
    const sp = await algorand.client.algod.getTransactionParams().do()
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: b.address,
      receiver: b.address,
      amount: 0,
      note: new TextEncoder().encode(note),
      suggestedParams: { ...sp, fee: 0, flatFee: true },
    })
    return { at, note, proposalHash: ok.hash, txn: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64') }
  })

  app.post('/proposals/:id/vote', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    if (!enabled) return reply.code(404).send({ error: 'governance_off' })
    const { id } = idParam.parse(req.params)
    const parsed = voteBody.safeParse(req.body)
    if (!parsed.success) {
      const tooLong = typeof (req.body as { signedTxn?: unknown } | null)?.signedTxn === 'string' && ((req.body as { signedTxn: string }).signedTxn.length > VOTE_SIGNED_TXN_MAX_CHARS)
      return reply.code(400).send({ error: 'bad_request', message: tooLong ? 'The signed vote is longer than any wallet makes. Nothing was counted.' : 'The vote is incomplete: an address, an option, the time and the signed transaction. Vote again.' })
    }
    const b = parsed.data
    const now = Math.floor(Date.now() / 1000)
    if (Math.abs(now - b.at) > VOTE_CLOCK_SKEW_SECONDS) return reply.code(400).send({ error: 'vote_expired', message: 'This vote was signed too long ago. Vote again.' })
    const ok = await ballot(id, b.address, b.option, reply)
    if (!('label' in ok)) return ok
    // signed inside the vote: from the snapshot up to the end, never after (the database checks it too)
    if (b.at >= ok.endsAt) return reply.code(410).send({ error: 'signed_after_end', message: 'This vote is dated after the vote ends.' })
    if (b.at < ok.snapshotAt) return reply.code(400).send({ error: 'vote_expired', message: 'This vote is dated before the proposal opened. Vote again.' })

    let stxn: algosdk.SignedTransaction
    try {
      stxn = algosdk.decodeSignedTransaction(Buffer.from(b.signedTxn, 'base64'))
    } catch {
      return reply.code(400).send({ error: 'signed_txn_invalid', message: 'The wallet sent back something that is not a signed transaction. Vote again.' })
    }
    const t = stxn.txn
    const pay = t.payment
    const checks: Record<string, boolean> = {
      type: t.type === algosdk.TransactionType.pay && pay !== undefined,
      sender: t.sender.toString() === b.address,
      receiver: pay?.receiver.toString() === b.address,
      amount: pay?.amount === 0n,
      close: pay?.closeRemainderTo === undefined,
      rekey: t.rekeyTo === undefined,
      fee: signFeeOk(stxn),
      genesis: Buffer.from(t.genesisHash ?? new Uint8Array()).toString('base64') === config.genesisHash,
      note: new TextDecoder().decode(t.note) === voteNote(config.domain, id, b.option, ok.label, b.address, b.at, ok.hash),
      // a vote is one transaction on its own, like a sign-in: no group, no lease (neither is in what the API built)
      group: t.group === undefined || t.group.every((x) => x === 0),
      lease: t.lease === undefined || t.lease.every((x) => x === 0),
    }
    const failed = Object.keys(checks).filter((k) => !checks[k])
    if (failed.length > 0) return reply.code(401).send({ error: 'vote_txn_mismatch', failed, message: 'The wallet signed something other than this vote. Nothing was counted; vote again.' })
    const other = { error: 'account_type_unsupported', message: 'Vote with a standard or a Falcon account; multisig and logicsig votes are not supported.' }
    if (stxn.sig === undefined && stxn.pqsig === undefined) return reply.code(401).send(other)

    // a rekeyed account signs with its auth address (an ed25519 or a Falcon key); the same check as sign-in
    const who = await accountSigner(algorand.client.algod, t.sender)
    if (!who.ok) return reply.code(503).send({ error: 'busy', message: 'Could not check the account right now. Try again.' })
    const signer = who.signer
    const verdict = signatureCheck(stxn, signer)
    if (verdict === 'unsupported') return reply.code(401).send(other)
    if (verdict === 'invalid') return reply.code(401).send({ error: 'signature_invalid', message: "The signature is not this wallet's key. Nothing was counted." })

    // the newest signature wins; an older one (a replay of a public vote) never overwrites it
    let res: InsertResult
    try {
      res = await db
        .insertInto('proposal_votes')
        .values({ proposal_id: id, voter: b.address, option: b.option, power: ok.power, signed_at: BigInt(b.at), signer: signer.toString(), signed_txn: b.signedTxn, proposal_hash: ok.hash })
        .onConflict((oc) =>
          oc
            .columns(['proposal_id', 'voter'])
            .doUpdateSet({ option: b.option, signed_at: BigInt(b.at), signer: signer.toString(), signed_txn: b.signedTxn, proposal_hash: ok.hash, updated_at: new Date() })
            .where('proposal_votes.signed_at', '<', BigInt(b.at)),
        )
        .executeTakeFirst()
    } catch (e) {
      // the database's own checks (migration 0033): the vote ended or was hidden between the checks
      // above and the write (row-level security), or the vote is outside its window or hash (trigger)
      const code = (e as { code?: string }).code
      if (code === '42501') return reply.code(410).send({ error: 'closed', message: 'This vote has ended.' })
      if (code === '23514') return reply.code(409).send({ error: 'vote_refused', message: 'The vote does not match this proposal or its time. Vote again.' })
      throw e
    }
    if ((res.numInsertedOrUpdatedRows ?? 0n) === 0n) return reply.code(409).send({ error: 'newer_vote', message: 'This wallet already has a newer vote here.' })
    return { ok: true, option: b.option, power: ok.power }
  })
}
