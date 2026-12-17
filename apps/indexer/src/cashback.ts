import { createHash } from 'node:crypto'
import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import rewardsSpec from '@qwoop/contracts/artifacts/qwoop_rewards/QwoopRewards.arc56.json' with { type: 'json' }
import rewardsV2Spec from '@qwoop/contracts/artifacts/qwoop_rewards_v2/QwoopRewardsV2.arc56.json' with { type: 'json' }
import type { QwoopDb } from '@qwoop/db'
import { type FactoryVersions, specOf } from './factories.js'
import {
  CASHBACK_CAP_BPS,
  REWARDS_CHALLENGE_SECONDS,
  type RewardsGlobals,
  addShares,
  allocateEpoch,
  buildRewardTree,
  decodeRewardsGlobals,
  effectiveRoots,
  toHex,
} from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'
import { type AlertSink, consoleAlert } from './alert.js'
import type { KeeperSigner } from './keeper.js'

export interface CashbackOptions {
  db: QwoopDb
  algorand: AlgorandClient
  /**
   * The factories that pay their surplus to this rewards app, oldest first. The fees counted are
   * those paid on their curves only, and each one's surplus is swept in. A factory that pays another
   * rewards app belongs to that app's job (main.ts reads each factory's 'rw').
   */
  factoryAppIds: readonly bigint[]
  /** The version each factory runs (the startup checks): each is called through its own ARC-56. */
  factoryVersions?: FactoryVersions
  rewardsAppId: bigint
  /** The rewards contract's version (default 1): 2 is QwoopRewardsV2, called through its own ARC-56. */
  rewardsVersion?: 1 | 2
  /** Other application accounts that never earn cashback (the other job's factories and rewards app). */
  excludedAppIds?: readonly bigint[]
  /** Must be QwoopRewards' poster (its own key, or the keeper's); otherwise the job only reconciles. */
  signer: KeeperSigner
  /** The buyback: it buys on the curves and pays platform fees like a trader, but earns no cashback. */
  buybackAppId?: bigint
  /** The second buyback: it trades on the pool only, but it is never a trader to reward either. */
  buybackV2AppId?: bigint
  /** The indexer's watermark row (default 'main'): a week is built only once it has passed the week's end. */
  indexerName?: string
  /** Where an unknown pending root is reported, on every pass while it stands (default: a JSON line on stderr). */
  alert?: AlertSink
  /** A root is posted only when the week has at least this much to hand out (default 0.5 ALGO): below it, it waits for next week. */
  minBudget?: bigint
  /** A failed week is tried again after this many ms (default 1 hour). */
  retryAfterMs?: number
  /**
   * After a post, how long to wait for the node to show the new root as pending when the post's own
   * RootPosted event cannot be read (default 20 s, polled every `pollMs`, default 1 s).
   */
  confirmWaitMs?: number
  pollMs?: number
  /** For tests. */
  now?: () => Date
}

export interface CashbackOutcome {
  step: 'reconcile' | 'activate' | 'post'
  week?: string
  state: 'done' | 'skipped' | 'failed'
  txid?: string
  note?: string
}

const WEEK_MS = 7 * 24 * 3_600_000
/** The trades counted from the very first post: everything since the deploy. */
const BEGINNING = new Date(0)

/** Monday 00:00 UTC of the week holding `t`. */
export function weekStartOf(t: Date): Date {
  const day = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()))
  const sinceMonday = (day.getUTCDay() + 6) % 7
  return new Date(day.getTime() - sinceMonday * 86_400_000)
}

const same = (a: Uint8Array | Buffer | null | undefined, b: Uint8Array) => a != null && a.length === b.length && a.every((x, i) => x === b[i])
const isZero = (b: Uint8Array) => b.every((x) => x === 0)

/** QwoopRewards' (v1 and v2) RootPosted event: its ARC-28 selector and its arguments. */
const ROOT_POSTED_SIG = 'RootPosted(uint64,byte[],uint64,uint64,byte[],uint64)'
const ROOT_POSTED_SELECTOR = createHash('sha512-256').update(ROOT_POSTED_SIG).digest().subarray(0, 4)
const ROOT_POSTED_ARGS = algosdk.ABIType.from('(uint64,byte[],uint64,uint64,byte[],uint64)')

/**
 * The epoch and the go-live time (unix seconds) of `root`, from the RootPosted event in the logs of the
 * postRoot call that posted it; null when no such event is there. They come from the confirmed
 * transaction itself, so a node that lags behind it cannot give stale values.
 */
export function rootPostedOf(logs: readonly Uint8Array[] | undefined, root: Uint8Array): { epoch: bigint; liveAt: bigint } | null {
  for (const log of logs ?? []) {
    if (log.length < 4 || !ROOT_POSTED_SELECTOR.equals(Buffer.from(log.subarray(0, 4)))) continue
    let v: unknown[]
    try {
      // a copy: algosdk's decoder reads a subarray's buffer from its start, not from its offset
      v = ROOT_POSTED_ARGS.decode(log.slice(4)) as unknown[]
    } catch {
      continue
    }
    const [epoch, r, , , , liveAt] = v as [bigint, Uint8Array, bigint, bigint, Uint8Array, bigint]
    if (same(Uint8Array.from(r), root)) return { epoch: BigInt(epoch), liveAt: BigInt(liveAt) }
  }
  return null
}

/** A stored week as reconcile sees it. */
export interface OpenWeek {
  state: 'built' | 'posted' | 'failed'
  root: Uint8Array
  /** The epoch our post got on chain (null: not known yet). */
  chainEpoch: bigint | null
}

/**
 * What a read of the rewards app's globals says about a stored week: its next state, or null for no
 * change. A root that is neither waiting nor live was cancelled by the guardian, but only a read that
 * already shows our post can say so: QwoopRewards' epoch goes up by one on every postRoot and on
 * nothing else, so a read whose epoch is below the epoch our post got comes from a node that has not
 * reached the post's round yet (a lagging replica behind the load balancer). Such a read, or any read
 * while our epoch is not known, decides nothing; marking the week 'cancelled' from it would be for
 * good, and every later week would then stop on a live root the database calls cancelled.
 */
export function reconcileNext(w: OpenWeek, g: RewardsGlobals): 'live' | 'posted' | 'cancelled' | 'failed' | null {
  if (g.pendingAt !== 0n && same(w.root, g.pendingRoot)) return w.state === 'posted' && w.chainEpoch !== null ? null : 'posted'
  if (!isZero(g.liveRoot) && same(w.root, g.liveRoot)) return 'live'
  if (w.state === 'built') return 'failed'
  if (w.state === 'posted') return w.chainEpoch !== null && g.epoch >= w.chainEpoch ? 'cancelled' : null
  return null
}

interface ListEntry {
  address: string
  feePaid: bigint
  share: bigint
  total: bigint
}

/**
 * The published list, byte for byte: what anyone needs to rebuild the tree and check the root.
 * Amounts are strings (microALGO), entries sorted by address. Its sha256 goes on chain as dataHash.
 */
export function rewardListJson(meta: { rewardsAppId: bigint; weekStart: Date; windowStart: Date; weekEnd: Date; budget: bigint; allocated: bigint; toBuyback: bigint; total: bigint; root: Uint8Array }, entries: readonly ListEntry[]): string {
  const sorted = [...entries].sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
  return JSON.stringify({
    version: 1,
    rewardsAppId: meta.rewardsAppId.toString(),
    weekStart: meta.weekStart.toISOString(),
    windowStart: meta.windowStart.toISOString(),
    weekEnd: meta.weekEnd.toISOString(),
    capBps: CASHBACK_CAP_BPS.toString(),
    budget: meta.budget.toString(),
    allocated: meta.allocated.toString(),
    toBuyback: meta.toBuyback.toString(),
    total: meta.total.toString(),
    root: toHex(meta.root),
    leaf: 'sha256(0x00 || publicKey || uint64 total)',
    node: 'sha256(0x01 || lower || higher)',
    entries: sorted.map((e) => ({ address: e.address, feePaid: e.feePaid.toString(), share: e.share.toString(), total: e.total.toString() })),
  })
}

/**
 * The traders' cashback, once a week. Runs in the keeper's pass, does nothing
 * most of the time:
 *  1. Lines the stored weeks up with the chain: a posted root that went live is 'live', one that is
 *     neither waiting nor live was cancelled by the guardian. A 'built' row whose root is waiting on
 *     chain was posted (the process died before it wrote that down).
 *  2. Makes a root whose 48 h are over live (activate, 0.001 ALGO), so the API reads it plainly.
 *  3. On the first pass after Monday 00:00 UTC, for the week that just ended: sweeps every factory's
 *     surplus into QwoopRewards, splits what is unallocated over the platform fees each trader paid
 *     on the curves of every factory since the last posted window (allocateEpoch: pro rata, capped at half their fee), adds that
 *     onto the live totals, and posts the root with the list's hash. A week with nothing to hand
 *     out, or whose root gets cancelled, leaves its trades to the next week's window.
 * A week is built only once the indexer has applied a block from the week's end on, so a trade
 * indexed late is never left out. A waiting root that is not one of ours is never activated and
 * blocks every post until the guardian cancels it. Application accounts (the buyback, which buys
 * on the curves) earn nothing.
 * The contract checks the money (never more allocated than held); this only decides who gets it.
 */
export class CashbackJob {
  private readonly factories: AppClient[]
  private readonly rewards: AppClient
  private readonly minBudget: bigint
  private readonly retryAfterMs: number
  private readonly now: () => Date
  private warnedNotPoster = false
  /** When not_poster was last raised (null: never); repeated hourly while it lasts. */
  private notPosterAlertAt: number | null = null
  private readonly alert: AlertSink
  /** Application accounts: they trade (the buyback) or hold fees, never earn cashback. */
  private readonly excluded: Set<string>

  /** The rewards app this job posts to. */
  get rewardsAppId(): bigint {
    return this.o.rewardsAppId
  }

  constructor(private readonly o: CashbackOptions) {
    // the poster may be its own key, not the keeper's: register it with the client
    o.algorand.setSigner(o.signer, o.signer.signer)
    const client = (spec: unknown, appId: bigint) => o.algorand.client.getAppClientById({ appSpec: JSON.stringify(spec), appId, defaultSender: o.signer })
    // each through the ARC-56 of the version it runs (sweepSurplus keeps its signature in every one)
    this.factories = o.factoryAppIds.map((id) => client(specOf(id, o.factoryVersions), id))
    this.rewards = client(o.rewardsVersion === 2 ? rewardsV2Spec : rewardsSpec, o.rewardsAppId)
    this.minBudget = o.minBudget ?? 500_000n
    this.retryAfterMs = o.retryAfterMs ?? 3_600_000
    this.now = o.now ?? (() => new Date())
    this.alert = o.alert ?? consoleAlert
    this.excluded = new Set([...o.factoryAppIds, o.rewardsAppId, ...(o.excludedAppIds ?? []), ...(o.buybackAppId !== undefined ? [o.buybackAppId] : []), ...(o.buybackV2AppId !== undefined ? [o.buybackV2AppId] : [])].map((id) => algosdk.getApplicationAddress(id).toString()))
  }

  private async globals(): Promise<RewardsGlobals> {
    const app = await this.o.algorand.client.algod.getApplicationByID(this.o.rewardsAppId).do()
    return decodeRewardsGlobals((app.params?.globalState ?? []) as never)
  }

  /** The chain's clock (the last block's timestamp), which is what the contract compares against. */
  private async chainSeconds(round?: bigint): Promise<bigint> {
    const algod = this.o.algorand.client.algod
    const last = round ?? (await algod.status().do()).lastRound
    const block = await algod.block(last).headerOnly(true).do()
    return BigInt(block.block.header.timestamp)
  }

  /**
   * A waiting root that matches no week we built: someone else posted it (a leaked poster key, a
   * second process). It is never activated by us, and it is reported on every pass while it
   * stands, so the guardian can cancel it within the 48 h. A live root we never built is reported
   * the same way.
   */
  private async unknownRoot(g: RewardsGlobals): Promise<CashbackOutcome | null> {
    const known = async (root: Uint8Array) => (await this.epochs().select('week_start').where('root', '=', Buffer.from(root)).executeTakeFirst()) !== undefined
    // a live root we never built (an unknown one that went live): nothing can be posted on top of it
    if (!isZero(g.liveRoot) && !(await known(g.liveRoot))) {
      this.alert({ kind: 'unknown_live_root', message: `QwoopRewards ${this.o.rewardsAppId} has a live root that is not in the database`, rewardsAppId: this.o.rewardsAppId, root: toHex(g.liveRoot), liveTotal: g.liveTotal })
      return { step: 'post', state: 'failed', note: `unknown live root ${toHex(g.liveRoot)}: nothing posted` }
    }
    if (g.pendingAt === 0n || (await known(g.pendingRoot))) return null
    const liveAt = new Date(Number(g.pendingAt + REWARDS_CHALLENGE_SECONDS) * 1_000)
    this.alert({
      kind: 'unknown_pending_root',
      message: `QwoopRewards ${this.o.rewardsAppId} has a pending root that is not in the database: cancel it before ${liveAt.toISOString()}`,
      rewardsAppId: this.o.rewardsAppId,
      root: toHex(g.pendingRoot),
      pendingTotal: g.pendingTotal,
      postedAt: new Date(Number(g.pendingAt) * 1_000).toISOString(),
      liveAt: liveAt.toISOString(),
    })
    return { step: 'activate', state: 'failed', note: `unknown pending root ${toHex(g.pendingRoot)}: not activated, nothing posted until it is cancelled` }
  }

  /** `round` is the round the caller already knows (saves a status call). */
  async tick(round?: bigint): Promise<CashbackOutcome[]> {
    const out: CashbackOutcome[] = []
    let g = await this.globals()
    out.push(...(await this.reconcile(g)))

    // checked before anything else, whoever we are: a root we did not build blocks everything
    const unknown = await this.unknownRoot(g)
    if (unknown !== null) {
      out.push(unknown)
      return out
    }

    if (g.poster !== this.o.signer.toString()) {
      // nothing is posted while this lasts: a person must fix the key (QWOOP_POSTER_MNEMONIC) or setPoster
      const t = this.now().getTime()
      if (this.notPosterAlertAt === null || t - this.notPosterAlertAt >= 3_600_000) {
        this.notPosterAlertAt = t
        this.alert({
          kind: 'not_poster',
          message: `QwoopRewards ${this.o.rewardsAppId}: poster is ${g.poster}, this process signs as ${this.o.signer.toString()}; no cashback root is posted or activated`,
          rewardsAppId: this.o.rewardsAppId,
          poster: g.poster,
          signer: this.o.signer.toString(),
        })
      }
      if (!this.warnedNotPoster) {
        this.warnedNotPoster = true
        out.push({ step: 'post', state: 'skipped', note: `the keeper is not the poster (${g.poster})` })
      }
      return out
    }

    const chainNow = await this.chainSeconds(round)
    if (g.pendingAt !== 0n && chainNow >= g.pendingAt + REWARDS_CHALLENGE_SECONDS) {
      out.push(await this.activate())
      g = await this.globals()
      out.push(...(await this.reconcile(g)))
    }

    const post = await this.postWeek(g, chainNow)
    if (post) out.push(post)
    return out
  }

  /** Step 1: what the chain says about the weeks we posted. */
  private async reconcile(g: RewardsGlobals): Promise<CashbackOutcome[]> {
    const db = this.o.db
    const out: CashbackOutcome[] = []
    const open = await this.epochs().select(['week_start', 'state', 'root', 'chain_epoch']).where('state', 'in', ['built', 'posted', 'failed']).where('root', 'is not', null).execute()
    for (const row of open) {
      const week = row.week_start.toISOString()
      const next = reconcileNext({ state: row.state as OpenWeek['state'], root: row.root!, chainEpoch: row.chain_epoch }, g)
      if (next === null) continue
      const set: Record<string, unknown> = { state: next, updated_at: new Date() }
      // a post whose confirmation got lost (it went through after all), or whose epoch was not known yet:
      // this read shows the root waiting, so its epoch and go-live time are the post's
      if (next === 'posted') Object.assign(set, { chain_epoch: g.epoch, live_at: new Date(Number(g.pendingAt + REWARDS_CHALLENGE_SECONDS) * 1_000), last_error: null })
      if (next === 'failed') set.last_error = 'built but never posted'
      await db.updateTable('reward_epochs').set(set).where('rewards_app_id', '=', this.o.rewardsAppId).where('week_start', '=', row.week_start).execute()
      out.push({ step: 'reconcile', week, state: 'done', note: next })
    }
    return out
  }

  /** Step 2: a root past its challenge time goes live. */
  private async activate(): Promise<CashbackOutcome> {
    try {
      const r = await this.o.algorand.newGroup().addAppCallMethodCall(await this.rewards.params.call({ method: 'activate', args: [], note: this.note('activate'), maxFee: microAlgo(2_000) })).send({ populateAppCallResources: true })
      return { step: 'activate', state: 'done', txid: r.txIds.at(-1) as string }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // a claim may have promoted it in the meantime
      if (msg.includes('nothing to activate')) return { step: 'activate', state: 'skipped', note: 'already live' }
      return { step: 'activate', state: 'failed', note: msg.slice(0, 300) }
    }
  }

  /** Step 3: the week that just ended, once. */
  private async postWeek(g: RewardsGlobals, chainNow: bigint): Promise<CashbackOutcome | null> {
    const db = this.o.db
    const now = this.now()
    const weekEnd = weekStartOf(now)
    const weekStart = new Date(weekEnd.getTime() - WEEK_MS)
    const week = weekStart.toISOString()

    const existing = await this.epochs().select(['state', 'updated_at']).where('week_start', '=', weekStart).executeTakeFirst()
    if (existing !== undefined && (existing.state !== 'failed' || now.getTime() - existing.updated_at.getTime() < this.retryAfterMs)) return null
    // one root waits at a time: a waiting root that is not live yet holds the next one back
    if (g.pendingAt !== 0n && chainNow < g.pendingAt + REWARDS_CHALLENGE_SECONDS) return null
    // the trades of the week are complete only once the indexer has applied a block from its end
    // on: after downtime or lag, building now would leave the late trades out for good
    const indexed = await db.selectFrom('indexer_state').select(['block_round', 'block_time']).where('name', '=', this.o.indexerName ?? 'main').executeTakeFirst()
    if (indexed?.block_time == null || indexed.block_time.getTime() < weekEnd.getTime()) {
      return { step: 'post', week, state: 'skipped', note: `waiting for the indexer to pass ${weekEnd.toISOString()} (at ${indexed?.block_time?.toISOString() ?? 'nothing yet'})` }
    }
    if (existing !== undefined) await db.deleteFrom('reward_epochs').where('rewards_app_id', '=', this.o.rewardsAppId).where('week_start', '=', weekStart).execute()

    const fail = async (windowStart: Date, note: string, extra: Record<string, unknown> = {}): Promise<CashbackOutcome> => {
      await db
        .insertInto('reward_epochs')
        .values({ rewards_app_id: this.o.rewardsAppId, week_start: weekStart, window_start: windowStart, week_end: weekEnd, state: 'failed', budget: 0n, allocated: 0n, to_buyback: 0n, total: 0n, list_json: '', last_error: note.slice(0, 2_000), ...extra })
        .onConflict((oc) => oc.columns(['rewards_app_id', 'week_start']).doUpdateSet({ state: 'failed', last_error: note.slice(0, 2_000), updated_at: new Date() }))
        .execute()
      return { step: 'post', week, state: 'failed', note: note.slice(0, 300) }
    }

    // the window: from where the last posted one ended (cancelled and empty weeks roll over)
    const last = await this.epochs().select(sql<Date | null>`max(week_end)`.as('end')).where('state', 'in', ['posted', 'live']).executeTakeFirst()
    const windowStart = last?.end ?? BEGINNING

    // the base: the totals of the root that is live now, which must add up to what the chain holds
    const { live } = effectiveRoots(g, chainNow)
    let base = new Map<string, bigint>()
    if (!isZero(live.root)) {
      const baseRow = await this.epochs().select(['week_start']).where('root', '=', Buffer.from(live.root)).where('state', 'in', ['posted', 'live']).executeTakeFirst()
      if (baseRow === undefined) return fail(windowStart, `the live root ${toHex(live.root)} is not in the database`)
      const rows = await db.selectFrom('reward_entries').select(['address', 'total']).where('rewards_app_id', '=', this.o.rewardsAppId).where('week_start', '=', baseRow.week_start).execute()
      base = new Map(rows.map((r) => [r.address, r.total]))
    }
    const baseSum = [...base.values()].reduce((s, v) => s + v, 0n)
    if (baseSum !== live.total) return fail(windowStart, `stored totals add up to ${baseSum}, the live root allocates ${live.total}`)

    // every factory's surplus (block rewards) comes in first; 'no surplus' is fine
    for (const factory of this.factories) {
      try {
        await this.o.algorand.newGroup().addAppCallMethodCall(await factory.params.call({ method: 'sweepSurplus', args: [], note: this.note('sweep'), maxFee: microAlgo(3_000) })).send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (!msg.includes('no surplus')) return fail(windowStart, `sweepSurplus on factory ${factory.appId}: ${msg}`)
      }
    }
    const budget = await this.unallocated()

    // the curves of this app's factories (another rewards app pays for the others' trades)
    const fees = await db
      .selectFrom('trades')
      .select(['trader', sql<string>`sum(fee_platform)`.as('fee')])
      .where('factory_app_id', 'in', [...this.o.factoryAppIds])
      .where('trader', 'is not', null)
      .where('phase', '<>', 'pool')
      .where('block_time', '>=', windowStart)
      .where('block_time', '<', weekEnd)
      .groupBy('trader')
      .execute()
    const paid = new Map(fees.map((f) => [f.trader as string, BigInt(f.fee)]).filter(([a, v]) => (v as bigint) > 0n && !this.excluded.has(a as string)) as [string, bigint][])

    const empty = async (note: string): Promise<CashbackOutcome> => {
      await db.insertInto('reward_epochs').values({ rewards_app_id: this.o.rewardsAppId, week_start: weekStart, window_start: windowStart, week_end: weekEnd, state: 'empty', budget, allocated: 0n, to_buyback: 0n, total: live.total, list_json: '', last_error: note }).execute()
      return { step: 'post', week, state: 'skipped', note }
    }
    if (paid.size === 0) return empty('no platform fees in the window')
    if (budget < this.minBudget) return empty(`budget ${budget} below ${this.minBudget}`)

    const alloc = allocateEpoch(budget, paid)
    if (alloc.allocated === 0n && alloc.toBuyback === 0n) return empty('nothing to allocate')
    const totals = addShares(base, alloc.shares)
    const tree = buildRewardTree(totals)
    if (tree.sum !== live.total + alloc.allocated) return fail(windowStart, `tree sums to ${tree.sum}, expected ${live.total + alloc.allocated}`)

    const entries: ListEntry[] = [...totals].map(([address, total]) => ({ address, total, feePaid: paid.get(address) ?? 0n, share: alloc.shares.get(address) ?? 0n }))
    const listJson = rewardListJson({ rewardsAppId: this.o.rewardsAppId, weekStart, windowStart, weekEnd, budget, allocated: alloc.allocated, toBuyback: alloc.toBuyback, total: tree.sum, root: tree.root }, entries)
    const dataHash = createHash('sha256').update(listJson).digest()

    // written down before the post: if the process dies in between, reconcile finds the root on chain
    await db.transaction().execute(async (tx) => {
      await tx
        .insertInto('reward_epochs')
        .values({ rewards_app_id: this.o.rewardsAppId, week_start: weekStart, window_start: windowStart, week_end: weekEnd, state: 'built', budget, allocated: alloc.allocated, to_buyback: alloc.toBuyback, total: tree.sum, root: Buffer.from(tree.root), data_hash: dataHash, list_json: listJson })
        .execute()
      for (let i = 0; i < entries.length; i += 1_000) {
        await tx
          .insertInto('reward_entries')
          .values(entries.slice(i, i + 1_000).map((e) => ({ rewards_app_id: this.o.rewardsAppId, week_start: weekStart, address: e.address, fee_paid: e.feePaid, share: e.share, total: e.total })))
          .execute()
      }
    })

    let sent: Awaited<ReturnType<ReturnType<AlgorandClient['newGroup']>['send']>>
    try {
      sent = await this.o.algorand
        .newGroup()
        .addAppCallMethodCall(await this.rewards.params.call({ method: 'postRoot', args: [tree.root, tree.sum, alloc.toBuyback, new Uint8Array(dataHash)], note: this.note('post'), maxFee: microAlgo(3_000) }))
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await db.updateTable('reward_epochs').set({ state: 'failed', last_error: msg.slice(0, 2_000), updated_at: new Date() }).where('rewards_app_id', '=', this.o.rewardsAppId).where('week_start', '=', weekStart).execute()
      return { step: 'post', week, state: 'failed', note: msg.slice(0, 300) }
    }
    // the post went through: from here on nothing marks the week failed (reconcile lines it up with the chain)
    const txid = sent.txIds.at(-1) as string
    const confirmation = sent.confirmations.at(-1)
    const postedRound = confirmation?.confirmedRound !== undefined ? BigInt(confirmation.confirmedRound) : null
    const done: CashbackOutcome = { step: 'post', week, state: 'done', txid, note: `${entries.length} addresses, ${alloc.allocated} allocated, ${alloc.toBuyback} to the buyback` }
    await db.updateTable('reward_epochs').set({ state: 'posted', txid, posted_round: postedRound, updated_at: new Date() }).where('rewards_app_id', '=', this.o.rewardsAppId).where('week_start', '=', weekStart).execute()
    // the epoch and the go-live time: from the post's own event; else from a read that shows the root
    // waiting (a read from a node behind the post's round would give the previous epoch's). Neither
    // known: left empty, and reconcile fills them in once a read shows the root
    try {
      let at = rootPostedOf(confirmation?.logs, tree.root)
      if (at === null) {
        const g2 = await this.waitForPending(tree.root)
        if (g2 !== null) at = { epoch: g2.epoch, liveAt: g2.pendingAt + REWARDS_CHALLENGE_SECONDS }
      }
      if (at !== null) {
        await db
          .updateTable('reward_epochs')
          .set({ chain_epoch: at.epoch, live_at: new Date(Number(at.liveAt) * 1_000), updated_at: new Date() })
          .where('rewards_app_id', '=', this.o.rewardsAppId)
          .where('week_start', '=', weekStart)
          .execute()
      } else done.note += '; its epoch is not known yet'
    } catch (e) {
      done.note += `; its epoch is not known yet (${(e instanceof Error ? e.message : String(e)).slice(0, 200)})`
    }
    return done
  }

  /** The globals once they show `root` waiting, polling for at most confirmWaitMs; null if they never do. */
  private async waitForPending(root: Uint8Array): Promise<RewardsGlobals | null> {
    const until = Date.now() + (this.o.confirmWaitMs ?? 20_000)
    for (;;) {
      const g = await this.globals()
      if (g.pendingAt !== 0n && same(g.pendingRoot, root)) return g
      if (Date.now() >= until) return null
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 1_000))
    }
  }

  /** This app's weeks (each rewards app has its own). */
  private epochs() {
    return this.o.db.selectFrom('reward_epochs').where('rewards_app_id', '=', this.o.rewardsAppId)
  }

  /** Two identical calls in the same validity window would have the same txid: a note tells them apart. */
  private note(what: string): string {
    return `qwoop cashback ${what} ${Date.now()}`
  }

  private async unallocated(): Promise<bigint> {
    const r = await this.rewards.send.call({ method: 'unallocated', args: [] })
    const v = r.return as unknown
    return BigInt((v as { returnValue?: bigint } | undefined)?.returnValue ?? (v as bigint))
  }
}

/**
 * Migration 0028 gives the rows written before it (all of the first rewards app's) the app id 0:
 * the first rewards app's job writes its id over them when the process starts (the entries follow
 * through their foreign key). Returns how many weeks and claims it adopted.
 */
export async function adoptLegacyRewardRows(db: QwoopDb, rewardsAppId: bigint): Promise<{ weeks: number; claims: number }> {
  return db.transaction().execute(async (tx) => {
    const w = await tx.updateTable('reward_epochs').set({ rewards_app_id: rewardsAppId }).where('rewards_app_id', '=', 0n).executeTakeFirst()
    const c = await tx.updateTable('reward_claims').set({ rewards_app_id: rewardsAppId }).where('rewards_app_id', '=', 0n).executeTakeFirst()
    return { weeks: Number(w.numUpdatedRows), claims: Number(c.numUpdatedRows) }
  })
}

/** The account a factory pays its surplus to (its 'rw' global, set at creation and never changed). */
export async function factoryRewardsAddress(algod: algosdk.Algodv2, factoryAppId: bigint): Promise<string | null> {
  const app = await algod.getApplicationByID(factoryAppId).do()
  const rw = (app.params?.globalState ?? []).find((kv) => Buffer.from(kv.key).toString() === 'rw')
  const bytes = rw?.value.bytes
  return bytes !== undefined && bytes.length === 32 ? algosdk.encodeAddress(bytes) : null
}

/**
 * Which configured rewards app each factory pays (oldest first in each list): every factory
 * belongs to the cashback of the rewards app its surplus goes to. Factories paying none of them
 * are listed apart (their traders earn no cashback here).
 */
export function groupFactoriesByRewards(rewardsAppIds: readonly bigint[], payees: ReadonlyMap<bigint, string | null>): { byRewards: Map<bigint, bigint[]>; unmatched: bigint[] } {
  const byAddress = new Map(rewardsAppIds.map((id) => [algosdk.getApplicationAddress(id).toString(), id]))
  const byRewards = new Map<bigint, bigint[]>(rewardsAppIds.map((id) => [id, []]))
  const unmatched: bigint[] = []
  for (const [factory, payee] of payees) {
    const id = payee !== null ? byAddress.get(payee) : undefined
    if (id === undefined) unmatched.push(factory)
    else byRewards.get(id)!.push(factory)
  }
  return { byRewards, unmatched }
}
