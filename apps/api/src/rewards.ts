import type { QwoopDb } from '@qwoop/db'
import {
  CLAIM_BOX_MBR,
  type RewardTree,
  type RewardsGlobals,
  SPONSORED_CLAIM_MIN,
  buildRewardTree,
  claimBoxName,
  claimPayout,
  decodeRewardsGlobals,
  effectiveRoots,
  toHex,
} from '@qwoop/market'
import rewardsV2Spec from '@qwoop/contracts/artifacts/qwoop_rewards_v2/QwoopRewardsV2.arc56.json' with { type: 'json' }
import type algosdk from 'algosdk'
import { type RetryOptions, sameProgram, withRetry } from './startup.js'

/** What /v1/rewards/:address returns: everything the claim card needs. */
export interface RewardsView {
  address: string
  live: {
    /** The week whose root claims are checked against; null before the first root. */
    week: string | null
    /** Earned so far, as in the leaf. */
    total: bigint
    claimed: bigint
    /** What a claim pays now (the first one keeps CLAIM_BOX_MBR back for the claim box). */
    payout: bigint
    firstClaim: boolean
    /** The proof `claim` takes, hex; null when there is nothing to claim. */
    proof: string | null
    /** Whether the fee sponsor would pay the claim's fee (its minimum payout; its daily caps still apply). */
    sponsorEligible: boolean
  }
  /** A root still in its 48 h: what this address will have once it goes live. */
  pending: { week: string; total: bigint; share: bigint; liveAt: string } | null
  history: { week: string; weekEnd: string; state: string; feePaid: bigint; share: bigint; total: bigint }[]
  rules: { sponsoredFrom: bigint | null; boxDeposit: bigint; capBps: bigint }
}

export interface ClaimArgs {
  total: bigint
  proof: Uint8Array
  payout: bigint
}

const same = (a: Uint8Array | Buffer | null, b: Uint8Array) => a !== null && a.length === b.length && a.every((x, i) => x === b[i])
const isZero = (b: Uint8Array) => b.every((x) => x === 0)

/**
 * Reads the cashback for the API: the chain says which root is live (QwoopRewards' globals) and what
 * an address already claimed (its box); the database has the lists behind the roots, from which the
 * proofs are rebuilt. A tree is rebuilt once per week and kept for the next requests.
 */
export class RewardsService {
  private readonly trees = new Map<string, RewardTree>()
  private cached: { at: number; g: RewardsGlobals; now: bigint } | null = null

  constructor(
    private readonly db: QwoopDb,
    private readonly algod: algosdk.Algodv2,
    readonly appId: bigint,
    /** The fee sponsor's minimum claim (its limits), or null with no sponsor. */
    private readonly sponsoredFrom: bigint | null = SPONSORED_CLAIM_MIN,
    /** How long the globals are reused (default 5 s; a block is ~2.8 s). */
    private readonly cacheMs = 5_000,
  ) {}

  /** The globals and the chain's clock, reused for cacheMs. */
  async state(): Promise<{ g: RewardsGlobals; now: bigint }> {
    if (this.cached !== null && Date.now() - this.cached.at < this.cacheMs) return this.cached
    const [app, status] = await Promise.all([this.algod.getApplicationByID(this.appId).do(), this.algod.status().do()])
    const block = await this.algod.block(status.lastRound).headerOnly(true).do()
    const g = decodeRewardsGlobals((app.params?.globalState ?? []) as never)
    this.cached = { at: Date.now(), g, now: BigInt(block.block.header.timestamp) }
    return this.cached
  }

  private async weekOfRoot(root: Uint8Array): Promise<{ week_start: Date; live_at: Date | null } | undefined> {
    if (isZero(root)) return undefined
    return this.epochs().select(['week_start', 'live_at']).where('root', '=', Buffer.from(root)).where('state', 'in', ['posted', 'live']).executeTakeFirst()
  }

  private async tree(week: Date): Promise<RewardTree> {
    const key = week.toISOString()
    const hit = this.trees.get(key)
    if (hit) return hit
    const rows = await this.db.selectFrom('reward_entries').select(['address', 'total']).where('rewards_app_id', '=', this.appId).where('week_start', '=', week).execute()
    const tree = buildRewardTree(new Map(rows.map((r) => [r.address, r.total])))
    if (this.trees.size >= 4) this.trees.delete(this.trees.keys().next().value as string)
    this.trees.set(key, tree)
    return tree
  }

  /** What the address has claimed, and whether its claim box exists yet. */
  async claimed(address: string): Promise<{ claimed: bigint; firstClaim: boolean }> {
    try {
      const box = await this.algod.getApplicationBoxByName(this.appId, claimBoxName(address)).do()
      const v = box.value
      let n = 0n
      for (const b of v) n = (n << 8n) | BigInt(b)
      return { claimed: n, firstClaim: false }
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status
      if (status === 404) return { claimed: 0n, firstClaim: true }
      throw e
    }
  }

  /** The arguments of a claim for this address now, or null when it has nothing to claim. */
  async claimArgs(address: string): Promise<ClaimArgs | null> {
    const { g, now } = await this.state()
    const { live } = effectiveRoots(g, now)
    const week = await this.weekOfRoot(live.root)
    if (week === undefined) return null
    const tree = await this.tree(week.week_start)
    const total = tree.total(address)
    if (total === undefined || total === 0n) return null
    const c = await this.claimed(address)
    const payout = claimPayout(total, c.claimed, c.firstClaim)
    if (payout === 0n) return null
    return { total, proof: tree.proof(address), payout }
  }

  async view(address: string): Promise<RewardsView> {
    const { g, now } = await this.state()
    const roots = effectiveRoots(g, now)
    const liveWeek = await this.weekOfRoot(roots.live.root)
    let total = 0n
    let proof: Uint8Array | null = null
    if (liveWeek !== undefined) {
      const tree = await this.tree(liveWeek.week_start)
      total = tree.total(address) ?? 0n
      if (total > 0n) proof = tree.proof(address)
    }
    const c = total > 0n ? await this.claimed(address) : { claimed: 0n, firstClaim: true }
    const payout = claimPayout(total, c.claimed, c.firstClaim)

    let pending: RewardsView['pending'] = null
    if (roots.pending !== null) {
      const w = await this.weekOfRoot(roots.pending.root)
      if (w !== undefined) {
        const e = await this.db.selectFrom('reward_entries').select(['total', 'share']).where('rewards_app_id', '=', this.appId).where('week_start', '=', w.week_start).where('address', '=', address).executeTakeFirst()
        if (e !== undefined) pending = { week: w.week_start.toISOString(), total: e.total, share: e.share, liveAt: new Date(Number(roots.pending.liveAt) * 1_000).toISOString() }
      }
    }

    const history = await this.db
      .selectFrom('reward_entries as e')
      .innerJoin('reward_epochs as w', (j) => j.onRef('w.week_start', '=', 'e.week_start').onRef('w.rewards_app_id', '=', 'e.rewards_app_id'))
      .select(['e.week_start', 'w.week_end', 'w.state', 'e.fee_paid', 'e.share', 'e.total'])
      .where('e.rewards_app_id', '=', this.appId)
      .where('e.address', '=', address)
      .where('w.state', 'in', ['posted', 'live', 'cancelled'])
      .orderBy('e.week_start', 'desc')
      .limit(12)
      .execute()

    return {
      address,
      live: {
        week: liveWeek?.week_start.toISOString() ?? null,
        total,
        claimed: c.claimed,
        payout,
        firstClaim: c.firstClaim,
        proof: payout > 0n && proof !== null ? toHex(proof) : null,
        sponsorEligible: this.sponsoredFrom !== null && payout >= this.sponsoredFrom,
      },
      pending,
      history: history.map((h) => ({ week: h.week_start.toISOString(), weekEnd: h.week_end.toISOString(), state: h.state, feePaid: h.fee_paid, share: h.share, total: h.total })),
      rules: { sponsoredFrom: this.sponsoredFrom, boxDeposit: CLAIM_BOX_MBR, capBps: 5_000n },
    }
  }

  /** The app's totals and its recent weeks (the public page). */
  async summary() {
    const { g, now } = await this.state()
    const roots = effectiveRoots(g, now)
    const weeks = await this.epochs()
      .select(['week_start', 'window_start', 'week_end', 'state', 'chain_epoch', 'budget', 'allocated', 'to_buyback', 'total', 'root', 'data_hash', 'txid', 'live_at'])
      .orderBy('week_start', 'desc')
      .limit(12)
      .execute()
    return {
      appId: this.appId,
      epoch: g.epoch,
      liveTotal: roots.live.total,
      claimedTotal: g.claimedTotal,
      toBuybackTotal: g.toBuybackTotal,
      pending: roots.pending ? { total: roots.pending.total, liveAt: new Date(Number(roots.pending.liveAt) * 1_000).toISOString() } : null,
      weeks: weeks.map((w) => ({
        week: w.week_start.toISOString(),
        windowStart: w.window_start.toISOString(),
        weekEnd: w.week_end.toISOString(),
        state: w.state,
        live: w.root !== null && same(w.root, roots.live.root),
        epoch: w.chain_epoch,
        budget: w.budget,
        allocated: w.allocated,
        toBuyback: w.to_buyback,
        total: w.total,
        root: w.root ? toHex(w.root) : null,
        dataHash: w.data_hash ? toHex(w.data_hash) : null,
        txid: w.txid,
        liveAt: w.live_at?.toISOString() ?? null,
      })),
    }
  }

  /** This app's weeks (each rewards app has its own, migration 0028). */
  private epochs() {
    return this.db.selectFrom('reward_epochs').where('rewards_app_id', '=', this.appId)
  }

  /** The published list of a week, byte for byte (its sha256 is the dataHash on chain). */
  async list(week: Date): Promise<string | null> {
    const row = await this.epochs().select(['list_json']).where('week_start', '=', week).where('state', 'in', ['posted', 'live', 'cancelled']).executeTakeFirst()
    return row?.list_json ?? null
  }
}

/** /v1/rewards/:address over every rewards app: one cashback, with each app's part. */
export interface MergedRewardsView extends RewardsView {
  /** Each rewards app's part, oldest first: its live week (for its list) and what a claim pays there now. */
  apps: { appId: bigint; week: string | null; total: bigint; payout: bigint }[]
}

const STATE_RANK: Record<string, number> = { live: 3, posted: 2, cancelled: 1 }

/**
 * The cashback of one address over several rewards apps (each factory pays its own; a trader who
 * traded on both has a part in each), as one view: the amounts add up, a week is one row, and one
 * claim pays every part. With one app it is that app's view as it is.
 */
export function mergeRewardViews(address: string, parts: readonly { appId: bigint; view: RewardsView }[], sponsoredFrom: bigint | null): MergedRewardsView {
  const apps = parts.map(({ appId, view }) => ({ appId, week: view.live.week, total: view.live.total, payout: view.live.payout }))
  if (parts.length === 1) return { ...parts[0]!.view, apps }
  const sum = (f: (v: RewardsView) => bigint) => parts.reduce((s, p) => s + f(p.view), 0n)
  const latest = (xs: (string | null)[]) => xs.reduce<string | null>((m, x) => (x !== null && (m === null || x > m) ? x : m), null)
  const payout = sum((v) => v.live.payout)
  const withPayout = parts.filter((p) => p.view.live.payout > 0n)

  const pendings = parts.map((p) => p.view.pending).filter((p): p is NonNullable<RewardsView['pending']> => p !== null)
  const pending =
    pendings.length === 0
      ? null
      : { week: latest(pendings.map((p) => p.week))!, total: pendings.reduce((s, p) => s + p.total, 0n), share: pendings.reduce((s, p) => s + p.share, 0n), liveAt: latest(pendings.map((p) => p.liveAt))! }

  // one row per week: a part cancelled in one app adds nothing while another app's part stands
  const weeks = new Map<string, RewardsView['history'][number] & { rank: number }>()
  for (const h of parts.flatMap((p) => p.view.history)) {
    const rank = STATE_RANK[h.state] ?? 0
    const w = weeks.get(h.week)
    if (w === undefined) {
      weeks.set(h.week, { ...h, rank })
      continue
    }
    const cancelled = h.state === 'cancelled'
    const wasCancelled = w.state === 'cancelled'
    w.feePaid += h.feePaid
    w.total += h.total
    if (wasCancelled && !cancelled) w.share = h.share
    else if (wasCancelled === cancelled) w.share += h.share
    if (rank > w.rank) Object.assign(w, { state: h.state, rank })
  }
  const history = [...weeks.values()].sort((a, b) => (a.week < b.week ? 1 : a.week > b.week ? -1 : 0)).slice(0, 12).map(({ rank: _rank, ...h }) => h)

  return {
    address,
    live: {
      week: latest(parts.map((p) => p.view.live.week)),
      total: sum((v) => v.live.total),
      claimed: sum((v) => v.live.claimed),
      payout,
      firstClaim: parts.some((p) => p.view.live.firstClaim && p.view.live.total > p.view.live.claimed),
      proof: withPayout.length === 1 ? withPayout[0]!.view.live.proof : null,
      sponsorEligible: sponsoredFrom !== null && payout > 0n && payout >= sponsoredFrom,
    },
    pending,
    history,
    rules: parts[0]!.view.rules,
    apps,
  }
}

/**
 * Every rewards app the API serves, oldest first (the first one is QwoopRewards 1, the default of
 * the routes that read one app). An address's cashback is summed over them, and one claim pays
 * every app that owes it something.
 */
export class RewardsSet {
  constructor(
    readonly services: readonly RewardsService[],
    private readonly sponsoredFrom: bigint | null = SPONSORED_CLAIM_MIN,
  ) {
    if (services.length === 0) throw new Error('RewardsSet needs at least one rewards app')
  }

  get appIds(): bigint[] {
    return this.services.map((s) => s.appId)
  }

  /** The app with this id (the first one when no id is given), or undefined when it is not served. */
  of(appId?: bigint): RewardsService | undefined {
    return appId === undefined ? this.services[0] : this.services.find((s) => s.appId === appId)
  }

  async view(address: string): Promise<MergedRewardsView> {
    const parts = await Promise.all(this.services.map(async (s) => ({ appId: s.appId, view: await s.view(address) })))
    return mergeRewardViews(address, parts, this.sponsoredFrom)
  }

  /** Each app's claim for this address now, oldest app first; empty when there is nothing to claim. */
  async claimArgs(address: string): Promise<{ appId: bigint; args: ClaimArgs }[]> {
    const all = await Promise.all(this.services.map(async (s) => ({ appId: s.appId, args: await s.claimArgs(address) })))
    return all.filter((c): c is { appId: bigint; args: ClaimArgs } => c.args !== null)
  }
}

/**
 * Before serving: QWOOP_REWARDS_V2_APP_ID must be this build's QwoopRewardsV2. A wrong id would have
 * the API build claims to another app and read its lookalike state as the cashback. Throws with the reason.
 */
export async function rewardsV2StartupCheck(algod: Pick<algosdk.Algodv2, 'getApplicationByID'>, appId: bigint, retry?: RetryOptions): Promise<void> {
  let approval: Uint8Array | undefined
  try {
    approval = (await withRetry(() => algod.getApplicationByID(appId).do(), retry)).params?.approvalProgram
  } catch (e) {
    throw new Error(`rewards v2 ${appId} (QWOOP_REWARDS_V2_APP_ID) could not be read from the node: ${(e as Error).message}`)
  }
  if (approval === undefined || !sameProgram(approval, rewardsV2Spec.byteCode!.approval)) throw new Error(`rewards v2 ${appId} (QWOOP_REWARDS_V2_APP_ID) runs other code than this build's QwoopRewardsV2 artifact`)
}
