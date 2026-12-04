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
import type algosdk from 'algosdk'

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
    return this.db.selectFrom('reward_epochs').select(['week_start', 'live_at']).where('root', '=', Buffer.from(root)).where('state', 'in', ['posted', 'live']).executeTakeFirst()
  }

  private async tree(week: Date): Promise<RewardTree> {
    const key = week.toISOString()
    const hit = this.trees.get(key)
    if (hit) return hit
    const rows = await this.db.selectFrom('reward_entries').select(['address', 'total']).where('week_start', '=', week).execute()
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
        const e = await this.db.selectFrom('reward_entries').select(['total', 'share']).where('week_start', '=', w.week_start).where('address', '=', address).executeTakeFirst()
        if (e !== undefined) pending = { week: w.week_start.toISOString(), total: e.total, share: e.share, liveAt: new Date(Number(roots.pending.liveAt) * 1_000).toISOString() }
      }
    }

    const history = await this.db
      .selectFrom('reward_entries as e')
      .innerJoin('reward_epochs as w', 'w.week_start', 'e.week_start')
      .select(['e.week_start', 'w.week_end', 'w.state', 'e.fee_paid', 'e.share', 'e.total'])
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
    const weeks = await this.db
      .selectFrom('reward_epochs')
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

  /** The published list of a week, byte for byte (its sha256 is the dataHash on chain). */
  async list(week: Date): Promise<string | null> {
    const row = await this.db.selectFrom('reward_epochs').select(['list_json']).where('week_start', '=', week).where('state', 'in', ['posted', 'live', 'cancelled']).executeTakeFirst()
    return row?.list_json ?? null
  }
}
