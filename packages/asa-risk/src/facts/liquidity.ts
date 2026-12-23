/**
 * liquidity and lpLock. Pools come from the caller (its database) or are derived: a Tinyman v2 pool
 * is the LogicSig of (validator, max(asset ids), min(asset ids)), so its address needs no lookup; a
 * Tinyman v1.1 pool likewise, from its own LogicSig.
 */
import type { AssetParams } from '../chain-reader.js'
import { logicSigAddress } from '../lockers.js'
import type { Bps, Evidence, Fact, LpLockValue } from '../report.js'
import { THRESHOLDS } from '../thresholds.js'
import { bps } from './supply.js'

/** Tinyman v2 pool LogicSig (checked against the USDC/ALGO pool on mainnet in packages/market). */
const TINYMAN_V2_POOL_TEMPLATE = '06801800000000000000000000000000000000000000000000000081005b3500340031181244311981011244810143'

export function tinymanV2PoolProgram(validator: bigint, assetA: bigint, assetB: bigint): Uint8Array {
  const p = new Uint8Array(Buffer.from(TINYMAN_V2_POOL_TEMPLATE, 'hex'))
  const v = new DataView(p.buffer)
  const [hi, lo] = assetA > assetB ? [assetA, assetB] : [assetB, assetA]
  v.setBigUint64(3, validator)
  v.setBigUint64(11, hi)
  v.setBigUint64(19, lo)
  return p
}

export const tinymanV2PoolAddress = (validator: bigint, assetA: bigint, assetB: bigint) => logicSigAddress(tinymanV2PoolProgram(validator, assetA, assetB))

/**
 * Tinyman v1.1 pool LogicSig (TEAL v4): the program with its three template values written as
 * varints, so its length changes with them. Read from a v1.1 pool's own signature on mainnet;
 * TMPL_ASSET_ID_2 (the smaller id, 0 for ALGO) comes first, then TMPL_ASSET_ID_1, then the validator.
 */
const TINYMAN_V11_POOL_HEAD = '0420080100'
const TINYMAN_V11_POOL_MID = '030405062524' + '0d443109320312443115320312443120320312443204220d44330100310012443301102107124433011881'
const TINYMAN_V11_POOL_TAIL =
  '1244330119221233011b2104121037011a008009626f6f747374726170121040005c33011923124433011b81021237011a00800473776170121040023b33011b22124437011a0080046d696e741240013b37011a0080046275726e1240019837011a00800672656465656d1240025b37011a008004666565731240027900210621052423124d3204124437011a0117251237011a0217241210443302003100124433021021041244330221231244330222231c1244330223210712443302242312443302258008544d504f4f4c3131124433022651000f800f54696e796d616e506f6f6c312e31201244330227801368747470733a2f2f74696e796d616e2e6f726712443302293203124433022a3203124433022b3203124433022c32031244330300310012443303102105124433031125124433031431001244330312231244242313400010330101330201083303010835014201b1330400310012443304102105124433041124124433041431001244330412231244330101330201083303010833040108350142017c32042106124437011c013100134437011c0133041412443302003100134433021431001244330300330200124433021125124433031433030733031022124d310012443303112333031022124d24124433040031001244330414330200124433010133040108350142011132042106124437011c013100134437011c01330214124433031433030733031022124d37011c0112443302003100124433021433040012443302112512443303003100124433031433030733031022124d33040012443303112333031022124d24124433040031001344330414310012443301013302010833030108350142009032042105124437011c013100134433020037011c011244330200310013443303003100124433021433020733021022124d3100124433031433030733031022124d330200124433010133030108350142003e32042104124437011c013100134433021433020733021022124d37011c011244330101330201083501420012320421041244330101330201083501420000330000310013443300073100124433000834010f43'

function uvarint(n: bigint): string {
  if (n < 0n || n > 0xffff_ffff_ffff_ffffn) throw new RangeError(`not a uint64: ${n}`)
  const out: number[] = []
  do {
    const b = Number(n & 0x7fn)
    n >>= 7n
    out.push(n > 0n ? b | 0x80 : b)
  } while (n > 0n)
  return Buffer.from(out).toString('hex')
}

export function tinymanV11PoolProgram(validator: bigint, assetA: bigint, assetB: bigint): Uint8Array {
  if (validator <= 0n || assetA < 0n || assetB < 0n || assetA === assetB) throw new RangeError('a v1.1 pool needs a validator and two different assets')
  const [hi, lo] = assetA > assetB ? [assetA, assetB] : [assetB, assetA]
  return new Uint8Array(Buffer.from(TINYMAN_V11_POOL_HEAD + uvarint(lo) + uvarint(hi) + TINYMAN_V11_POOL_MID + uvarint(validator) + TINYMAN_V11_POOL_TAIL, 'hex'))
}

export const tinymanV11PoolAddress = (validator: bigint, assetA: bigint, assetB: bigint) => logicSigAddress(tinymanV11PoolProgram(validator, assetA, assetB))

export const USDC = 31566704n

export interface PoolReading {
  protocol: 'tinyman_v2' | 'tinyman_v1_1' | 'pact' | 'pact_stableswap' | 'other'
  address: string
  appId?: bigint
  lpAssetId: bigint
  /** The other asset of the pair (0 = ALGO). */
  quoteAssetId: bigint
  reserveToken: bigint
  reserveQuote: bigint
  /** LP issued (Tinyman issued_pool_tokens, v1.1 ilt, Pact L). */
  issued: bigint
  /** Tinyman v1.1: issued LP the pool still holds for users to redeem (theirs, not locked). */
  owedInPool?: bigint
}

export interface LiquidityValue {
  mainPool: { protocol: string; address: string; appId?: string; quoteAssetId: string } | null
  /** Twice the quote side, in microALGO; null when the quote cannot be priced in ALGO. */
  tvlMicroAlgo: string | null
  pools: number
  /** Every pool read, its reserves and its value (null when its quote has no ALGO price). */
  byPool: { protocol: string; address: string; appId?: string; quoteAssetId: string; reserveToken: string; reserveQuote: string; tvlMicroAlgo: string | null }[]
  /** The asset has a clawback: it can take tokens out of any pool. */
  clawbackCanDrain: boolean
}

/** quote amount -> microALGO. ALGO is 1:1; another quote needs its price (microALGO per base unit, scaled by 1e12). */
export type QuotePricer = (quoteAssetId: bigint, amount: bigint) => bigint | null

export const PRICE_SCALE = 1_000_000_000_000n

/** A pricer from (quote, ALGO) pools: price = reserveAlgo / reserveQuote. */
export function pricerFrom(quotePools: { quoteAssetId: bigint; reserveQuote: bigint; reserveAlgo: bigint }[]): QuotePricer {
  const prices = new Map<bigint, bigint>()
  for (const q of quotePools) if (q.reserveQuote > 0n) prices.set(q.quoteAssetId, (q.reserveAlgo * PRICE_SCALE) / q.reserveQuote)
  return (id, amount) => {
    if (id === 0n) return amount
    const p = prices.get(id)
    return p === undefined ? null : (amount * p) / PRICE_SCALE
  }
}

export function liquidityFact(assetId: string, p: AssetParams, pools: PoolReading[], price: QuotePricer, round: bigint): { fact: Fact<'liquidity', LiquidityValue>; main: PoolReading | null } {
  let main: PoolReading | null = null
  let mainTvl: bigint | null = null
  let unpriced = false
  for (const pool of pools) {
    const algo = price(pool.quoteAssetId, pool.reserveQuote)
    if (algo === null) {
      unpriced = true
      continue
    }
    const tvl = 2n * algo
    if (mainTvl === null || tvl > mainTvl) {
      mainTvl = tvl
      main = pool
    }
  }
  if (main === null && unpriced) {
    return { fact: { code: 'liquidity', status: 'unavailable', evidence: [{ kind: 'asset', ref: assetId }], degraded: true }, main: null }
  }
  const tvl = mainTvl ?? 0n
  return {
    fact: {
      code: 'liquidity',
      status: 'ok',
      level: tvl < THRESHOLDS.liquidityAttentionMicroAlgo ? 'attention' : tvl < THRESHOLDS.liquidityNoticeMicroAlgo ? 'notice' : 'info',
      value: {
        mainPool: main ? { protocol: main.protocol, address: main.address, ...(main.appId !== undefined ? { appId: main.appId.toString() } : {}), quoteAssetId: main.quoteAssetId.toString() } : null,
        tvlMicroAlgo: main ? tvl.toString() : '0',
        pools: pools.length,
        byPool: pools.map((x) => {
          const algo = price(x.quoteAssetId, x.reserveQuote)
          return {
            protocol: x.protocol,
            address: x.address,
            ...(x.appId !== undefined ? { appId: x.appId.toString() } : {}),
            quoteAssetId: x.quoteAssetId.toString(),
            reserveToken: x.reserveToken.toString(),
            reserveQuote: x.reserveQuote.toString(),
            tvlMicroAlgo: algo === null ? null : (2n * algo).toString(),
          }
        }),
        clawbackCanDrain: p.clawback !== null,
      },
      evidence: main ? [{ kind: 'account', ref: main.address, round: round.toString() }] : [{ kind: 'asset', ref: assetId, round: round.toString() }],
      // a pool we could not price might be the biggest
      degraded: unpriced,
    },
    main,
  }
}

export type LpHolderKind = 'burned_permanent' | 'burned_revocable' | 'kept_by_contract' | 'time_locked' | 'lock_expired' | 'farm' | 'contract_unclassified' | 'wallet'

export interface LpHolder {
  address: string
  amount: bigint
  kind: LpHolderKind
  /** For time_locked: unix seconds. */
  unlockAt?: bigint
  /** Who can withdraw it, when the locker says so (an expired lock goes back to its owner). */
  owner?: string
  evidence?: Evidence
}

export interface LpLockInput {
  pool: PoolReading
  lpParams: AssetParams
  lpTotal: bigint
  /** The LP the pool account itself holds (never issued). */
  poolLpBalance: bigint
  /** The LP the protocol keeps in the pool forever (1000 on Tinyman v2). */
  minimumLocked: bigint
  /** LP holders above the threshold, classified by the caller; the pool itself left out. */
  holders: LpHolder[]
  now: bigint
  round: bigint
  truncated: boolean
}

/** Unix seconds as ISO; past year 9999 (a lock meant as forever) the last representable second. */
export function isoSeconds(t: bigint): string {
  return t > 253_402_300_799n ? '9999-12-31T23:59:59.000Z' : new Date(Number(t) * 1000).toISOString()
}

export function lpLockFact(i: LpLockInput): Fact<'lpLock', LpLockValue> {
  const external = i.lpTotal - i.poolLpBalance
  const evidence: Evidence[] = [{ kind: 'account', ref: i.pool.address, round: i.round.toString() }, { kind: 'asset', ref: i.pool.lpAssetId.toString() }]
  // issued LP still in the pool for its users to redeem (Tinyman v1.1): theirs, so it counts as unlocked
  const owed = i.pool.owedInPool ?? 0n
  if (external < 0n || owed < 0n || external + owed > i.pool.issued) return { code: 'lpLock', status: 'unavailable', evidence, degraded: true }
  const lockedInPool = i.pool.issued - external - owed
  // LP sent into the pool above what it keeps: on Tinyman v2 nothing can take it out again (issued
  // never goes down without a removal). On Pact and Tinyman v1.1 this is not verified, so it counts as unclassified.
  const donated = lockedInPool > i.minimumLocked ? lockedInPool - i.minimumLocked : 0n
  const base = external + owed + donated
  const roles = i.lpParams
  const rolesExpected = roles.manager === null && roles.freeze === null && roles.clawback === null && (roles.reserve === null || roles.reserve === i.pool.address)
  const poolRef = { protocol: i.pool.protocol, address: i.pool.address, ...(i.pool.appId !== undefined ? { appId: i.pool.appId.toString() } : {}) }
  const zero = { burnedPermanent: 0, burnedRevocable: 0, keptByContract: 0, timeLocked: 0, lockExpired: 0, stakedInFarm: 0, smartContractUnclassified: 0, unlocked: 0 }
  if (base === 0n) return { code: 'lpLock', status: 'not_applicable', evidence, degraded: false }
  const sums: Record<LpHolderKind, bigint> = { burned_permanent: 0n, burned_revocable: 0n, kept_by_contract: 0n, time_locked: 0n, lock_expired: 0n, farm: 0n, contract_unclassified: 0n, wallet: 0n }
  if (i.pool.protocol === 'tinyman_v2') sums[roles.clawback !== null ? 'burned_revocable' : 'burned_permanent'] += donated
  else sums.contract_unclassified += donated
  let next: bigint | null = null
  // what each one can withdraw at once: its own LP plus its expired locks, added up per owner
  const withdrawable = new Map<string, bigint>()
  // time-locked LP still locked once the soon window has passed
  let lockedPastSoon = 0n
  for (const h of i.holders) {
    if (h.address === i.pool.address) continue
    // a clawback on the LP can take back what was "burned"
    const kind = roles.clawback === null ? h.kind : h.kind === 'burned_permanent' ? 'burned_revocable' : h.kind === 'kept_by_contract' ? 'contract_unclassified' : h.kind
    sums[kind] += h.amount
    if (kind === 'time_locked' && h.unlockAt !== undefined && (next === null || h.unlockAt < next)) next = h.unlockAt
    // a lock whose end is not known is not counted as lasting
    if (kind === 'time_locked' && h.unlockAt !== undefined && h.unlockAt - i.now >= THRESHOLDS.lpLockSoonSeconds) lockedPastSoon += h.amount
    // an expired lock counts for its owner only when the locker names one: a locker shared by many is no one's wallet
    const who = kind === 'wallet' ? h.address : kind === 'lock_expired' ? h.owner : undefined
    if (who !== undefined) withdrawable.set(who, (withdrawable.get(who) ?? 0n) + h.amount)
    if (h.evidence) evidence.push(h.evidence)
  }
  let largest: [string, bigint] | null = null
  for (const e of withdrawable) if (largest === null || e[1] > largest[1] || (e[1] === largest[1] && e[0] < largest[0])) largest = e
  const classified = sums.burned_permanent + sums.burned_revocable + sums.kept_by_contract + sums.time_locked + sums.lock_expired + sums.farm + sums.contract_unclassified
  // more classified than exists outside the pool: the reads disagree, so no shares are given. The
  // owed LP is in the base but never classified: what holders are said to hold must fit in the rest
  if (classified + owed > base) return { code: 'lpLock', status: 'unavailable', evidence, degraded: true }
  const b = {
    burnedPermanent: bps(sums.burned_permanent, base),
    burnedRevocable: bps(sums.burned_revocable, base),
    keptByContract: bps(sums.kept_by_contract, base),
    timeLocked: bps(sums.time_locked, base),
    lockExpired: bps(sums.lock_expired, base),
    stakedInFarm: bps(sums.farm, base),
    smartContractUnclassified: bps(sums.contract_unclassified, base),
    unlocked: 0,
  }
  // the rest, so small holders below the threshold do not vanish and the shares add up to 10000
  const counted = b.burnedPermanent + b.burnedRevocable + b.keptByContract + b.timeLocked + b.lockExpired + b.stakedInFarm + b.smartContractUnclassified
  b.unlocked = Math.max(0, 10_000 - counted)
  const secured: Bps = b.burnedPermanent + b.keptByContract + b.timeLocked
  // an unlock soon matters only when what stays locked past it falls under the threshold: a speck
  // of LP locked for a day must not move the level of a pool that is almost all burned
  const soon = next !== null && next - i.now < THRESHOLDS.lpLockSoonSeconds && bps(sums.burned_permanent + sums.kept_by_contract + lockedPastSoon, base) < THRESHOLDS.lpSecuredNoticeBps
  const level = !rolesExpected ? 'attention' : secured < THRESHOLDS.lpSecuredNoticeBps || soon ? 'notice' : 'info'
  return {
    code: 'lpLock',
    status: 'ok',
    level,
    value: {
      pool: poolRef,
      lpAssetId: i.pool.lpAssetId.toString(),
      externalLP: external.toString(),
      lockedInPool: lockedInPool.toString(),
      bps: b,
      nextUnlockAt: next === null ? null : isoSeconds(next),
      // the indexer does not sort by balance: from a cut list the largest is not known; nor is it when
      // the pool holds owed LP (Tinyman v1.1), which any one user may own all of
      largestWallet: largest === null || i.truncated || owed > 0n ? null : { address: largest[0], bps: bps(largest[1], base) },
      lpAssetRolesExpected: rolesExpected,
    },
    evidence,
    degraded: i.truncated,
  }
}
