/**
 * supply, reserve, top10 and creatorShare: pure arithmetic on what the caller read, in bigint.
 * The caller verifies burn places and lockers (hashes, addresses, auth-addr) before passing them.
 */
import type { AssetParams, Holding } from '../chain-reader.js'
import type { Bps, Evidence, Fact, SupplyValue, Top10Value } from '../report.js'
import { THRESHOLDS } from '../thresholds.js'

/** floor(part * 10000 / whole), within 0..10000; 0 when whole is 0. */
export function bps(part: bigint, whole: bigint): Bps {
  if (whole <= 0n || part <= 0n) return 0
  const v = (part * 10_000n) / whole
  return Number(v > 10_000n ? 10_000n : v)
}

export interface BurnHolding {
  address: string
  amount: bigint
  /** The registry entry that made it a burn place. */
  registryId: string
}

export interface SupplyInput {
  params: AssetParams
  /** Balance of params.reserve (0 when there is no reserve or it cannot hold the asset). */
  reserveBalance: bigint
  /** The reserve is a pool or a locker of the asset: what it holds stays in circulation. */
  reserveInCirculation?: boolean
  burns: BurnHolding[]
  round: bigint
}

export function supplyFact(assetId: string, s: SupplyInput): Fact<'supply', SupplyValue> {
  const p = s.params
  // one address counted once, even if it is both the reserve and a burn place
  const seen = new Set<string>()
  let burned = 0n
  for (const b of s.burns) {
    if (seen.has(b.address)) continue
    seen.add(b.address)
    burned += b.amount
  }
  const revocable = p.clawback !== null
  const burnedPermanent = revocable ? 0n : burned
  const reserveCounted = p.reserve !== null && !seen.has(p.reserve) && !s.reserveInCirculation ? s.reserveBalance : 0n
  let circulating = p.total - reserveCounted - burnedPermanent
  if (circulating < 0n) circulating = 0n
  return {
    code: 'supply',
    status: 'ok',
    level: 'info',
    value: {
      total: p.total.toString(),
      decimals: p.decimals,
      burnedPermanent: burnedPermanent.toString(),
      burnedRevocable: (revocable ? burned : 0n).toString(),
      reserveBalance: s.reserveBalance.toString(),
      reserveInCirculation: s.reserveInCirculation === true,
      circulatingSupply: circulating.toString(),
    },
    evidence: [{ kind: 'asset', ref: assetId, round: s.round.toString() }, ...s.burns.map((b): Evidence => ({ kind: 'registry', ref: `burn-vaults.json#${b.registryId}`, note: b.address }))],
    degraded: false,
  }
}

export type ReserveRole = 'none' | 'arc19_cid_pointer' | 'burn' | 'locker' | 'dex_pool' | 'known_issuer' | 'creator' | 'account'

export interface ReserveValue {
  address: string | null
  role: ReserveRole
  balance: string
  bps: Bps
  /** The reserve is set and a manager can point it elsewhere (the reserve is a convention, not a lock; an emptied role stays empty). */
  managerCanMove: boolean
}

export function reserveFact(
  assetId: string,
  p: AssetParams,
  reserveBalance: bigint,
  ctx: { arc19OnReserve: boolean; isBurn: boolean; isLocker: boolean; isPool: boolean; knownIssuer: boolean; round: bigint },
): Fact<'reserve', ReserveValue> {
  let role: ReserveRole
  if (p.reserve === null) role = 'none'
  // an ARC-19 digest cannot opt in, so a reserve with a balance is a real account
  else if (ctx.arc19OnReserve && reserveBalance === 0n) role = 'arc19_cid_pointer'
  else if (ctx.isBurn) role = 'burn'
  else if (ctx.isLocker) role = 'locker'
  else if (ctx.isPool) role = 'dex_pool'
  else if (ctx.knownIssuer) role = 'known_issuer'
  else if (p.reserve === p.creator) role = 'creator'
  else role = 'account'
  const share = bps(reserveBalance, p.total)
  const plain = role === 'account' || role === 'creator'
  return {
    code: 'reserve',
    status: 'ok',
    level: plain && share >= THRESHOLDS.reserveNoticeBps ? 'notice' : 'info',
    value: { address: p.reserve, role, balance: reserveBalance.toString(), bps: share, managerCanMove: p.reserve !== null && p.manager !== null },
    evidence: [{ kind: 'asset', ref: assetId, round: ctx.round.toString() }, ...(p.reserve ? [{ kind: 'account', ref: p.reserve, round: ctx.round.toString() } as Evidence] : [])],
    degraded: false,
  }
}

export interface Top10Input {
  circulating: bigint
  /** Holders above the read threshold, from one read. */
  holders: Holding[]
  /** Pools, burn places, the reserve, a factory's curve and lockers: out of the numerator. */
  excluded: Set<string>
  /** Lockers that publish owners: what each owner has locked, attributed to the owner. */
  custody: { locker: string; owners: Map<string, bigint> }[]
  /** Balances of lockers that do not publish owners (and what custody does not cover). */
  lockerBalances: Map<string, bigint>
  /** The read threshold; holders below it were not read. */
  minRead: bigint
  /** The list was cut by the page limit. */
  truncated: boolean
  round: bigint
  /** Holders found to be application accounts, with what their programs allow and who signs for them. */
  applications?: Map<string, Top10Application>
  /** Every holder that could change the level was checked for being an application. */
  applicationsChecked?: boolean
  /** The reserve: out of the numerator for what it holds itself, not for what it has locked. */
  reserve?: string | null
}

export interface Top10Application {
  appId: bigint
  updatable: boolean | null
  deletable: boolean | null
  /** An `itxn_field RekeyTo` in either program. */
  canRekey: boolean | null
  /** The account's auth-addr, read live (null: none). */
  authAddr: string | null
  /** Both program hashes are in the registry. */
  verified: boolean
}

/** Wallet balances with the locked tokens added back to their owners. Conserves the sum (property-tested). */
export function withCustody(holders: Holding[], custody: { owners: Map<string, bigint> }[]): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const h of holders) out.set(h.address, (out.get(h.address) ?? 0n) + h.amount)
  for (const c of custody) for (const [owner, amount] of c.owners) out.set(owner, (out.get(owner) ?? 0n) + amount)
  return out
}

export function top10Fact(t: Top10Input): Fact<'top10', Top10Value> {
  const wallets = withCustody(
    t.holders.filter((h) => !t.excluded.has(h.address)),
    t.custody,
  )
  // what the reserve has locked under its own name stays: it is in circulation, so it is in the top 10
  for (const x of t.excluded) if (x !== t.reserve) wallets.delete(x)
  if (t.reserve && wallets.get(t.reserve) === 0n) wallets.delete(t.reserve)
  const sorted = [...wallets].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : 1))
  const app = (a: string) => t.applications?.get(a)
  const immutable = (a: string) => {
    const x = app(a)
    return x !== undefined && x.updatable === false && x.deletable === false && x.canRekey === false && x.authAddr === null
  }
  // the 10 largest once `skip` is left out, refilled from below so 10 are still counted
  const top = (skip: (a: string) => boolean) => {
    const r = sorted.filter(([a]) => !skip(a)).slice(0, 10)
    const sum = r.reduce((s, [, a]) => s + a, 0n)
    // a holder below the read threshold can still be in the top 10 when fewer than 10 were read
    const err = bps(BigInt(Math.max(0, 10 - r.length)) * t.minRead, t.circulating)
    return { r, share: bps(sum, t.circulating), err }
  }
  const all = top(() => false)
  // only a verified immutable application (both registry hashes) is left out of the level. Any other
  // immutable one stays in it: immutable code can still have an admin written into it that pays
  // everything out (Neon, 21 Dec). Its share is reported beside the level, as context.
  const full = top((a) => immutable(a) && app(a)!.verified)
  const relaxed = top(immutable)
  const levelOf = (x: number) => (x >= THRESHOLDS.top10AttentionBps ? 2 : x >= THRESHOLDS.top10NoticeBps ? 1 : 0)
  const judge = (e: number) => levelOf(Math.min(10_000, full.share + (e && full.err)))
  const level = judge(0)
  let attributed = 0n
  for (const c of t.custody) for (const a of c.owners.values()) attributed += a
  let inLockers = 0n
  for (const a of t.lockerBalances.values()) inLockers += a
  const unattributed = inLockers > attributed ? inLockers - attributed : 0n
  const inImmutable = all.r.filter(([a]) => immutable(a)).reduce((s, [, x]) => s + x, 0n)
  const checked = t.applicationsChecked === true
  return {
    code: 'top10',
    status: 'ok',
    level: level === 2 ? 'attention' : level === 1 ? 'notice' : 'info',
    value: {
      bps: all.share,
      inLockersUnattributedBps: bps(unattributed, t.circulating),
      maxErrorBps: Math.min(10_000, all.share + all.err) - all.share,
      inImmutableApplicationsBps: checked ? bps(inImmutable, t.circulating) : null,
      withoutImmutableApplicationsBps: checked ? relaxed.share : null,
      holders: all.r.map(([address, amount]) => {
        const x = app(address)
        return { address, amount: amount.toString(), bps: bps(amount, t.circulating), ...(x ? { application: { appId: x.appId.toString(), updatable: x.updatable, deletable: x.deletable, canRekey: x.canRekey, authAddr: x.authAddr, verified: x.verified } } : {}) }
      }),
    },
    evidence: [
      { kind: 'asset', ref: 'holders', round: t.round.toString(), note: `holders above ${t.minRead}` },
      ...all.r.filter(([a]) => app(a) !== undefined).map(([a]) => ({ kind: 'application' as const, ref: app(a)!.appId.toString(), note: `holds for ${a}` })),
    ],
    // a cut list, or holders below the threshold that could move the level, leave it unsure
    degraded: t.truncated || judge(1) !== level,
  }
}

export interface CreatorShareValue {
  creator: string
  /** The wallet behind a factory, when params.creator is one. */
  resolvedFrom?: string
  amount: string
  bps: Bps
  /** The creator is also the reserve: its reserve balance is left out (the reserve fact covers it). */
  excludesReserve?: boolean
}

export function creatorShareFact(
  assetId: string,
  p: AssetParams,
  burnedPermanent: bigint,
  creator: { address: string | null; resolvedFrom?: string; amount: bigint; excludesReserve?: boolean; round: bigint },
): Fact<'creatorShare', CreatorShareValue> {
  const denominator = p.total - burnedPermanent
  if (creator.address === null) return { code: 'creatorShare', status: 'unavailable', evidence: [{ kind: 'asset', ref: assetId }], degraded: false }
  if (denominator <= 0n) return { code: 'creatorShare', status: 'not_applicable', evidence: [{ kind: 'asset', ref: assetId }], degraded: false }
  const share = bps(creator.amount, denominator)
  return {
    code: 'creatorShare',
    status: 'ok',
    level: share >= THRESHOLDS.creatorAttentionBps ? 'attention' : share >= THRESHOLDS.creatorNoticeBps ? 'notice' : 'info',
    value: { creator: creator.address, ...(creator.resolvedFrom ? { resolvedFrom: creator.resolvedFrom } : {}), amount: creator.amount.toString(), bps: share, ...(creator.excludesReserve ? { excludesReserve: true } : {}) },
    evidence: [{ kind: 'account', ref: creator.address, round: creator.round.toString() }],
    degraded: false,
  }
}
