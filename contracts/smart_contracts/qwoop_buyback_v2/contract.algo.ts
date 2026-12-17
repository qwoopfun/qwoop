import {
  Account,
  Application,
  Asset,
  BigUint,
  Bytes,
  Contract,
  Global,
  GlobalState,
  OpUpFeeSource,
  TransactionType,
  Txn,
  abimethod,
  assert,
  emit,
  ensureBudget,
  itxn,
  op,
  readonly,
} from '@algorandfoundation/algorand-typescript'
import type { biguint, bytes, uint64 } from '@algorandfoundation/algorand-typescript'
import { abiCall, methodSelector } from '@algorandfoundation/algorand-typescript/arc4'
import { tinymanPoolAddress } from '../lib/tinyman.algo'
import type { QwoopFactoryV2 } from '../qwoop_factory_v2/contract.algo'

/**
 * QwoopBuybackV2 (`qwoop-buyback/2`): the platform account of a factory deployed with it. It turns
 * the platform's share of the fees into $QWOOP burned and $QWOOP liquidity locked for good.
 *
 * What changes against QwoopBuyback 1:
 *  - It works on $QWOOP's Tinyman v2 pool only ($QWOOP graduated on Dec 6, 2026): `setToken`
 *    takes the ASA, not a launch on a curve.
 *  - The spend cap is anchored (GHSA-88xf-rp4v-3wqh, reported by oxhulk). QwoopBuyback 1 capped a
 *    poke at the pool's ALGO reserve × fee / 2 with the reserve read at poke time, so a front-buy
 *    many times the pool's size raised the cap with it, and the sandwich paid. Here:
 *      1. the cap uses min(live reserve, anchor). The anchor is the reserve seen at the last poke,
 *         and it rises by at most ANCHOR_STEP_BPS per poke, so no single group can lift it;
 *      2. a poke (and a harvest) refuses to run while the pool's price is more than
 *         MAX_DEVIATION_BPS away from its time-weighted average since the last observation, at
 *         least MIN_TWAP_SECONDS long. The average comes from Tinyman's own cumulative price,
 *         which a trade cannot move back in time: pushing the price for the poke means holding it
 *         there for minutes, against every arbitrageur.
 *  - Of each spend, `lpBps` adds liquidity to the pool (ALGO in, single-asset add: Tinyman swaps
 *    half inside the add and charges its fee on that half), and the rest buys $QWOOP for the
 *    BurnVault. The LP stays here: no code path sends it anywhere but back to the pool.
 *  - `harvest` takes only what the LP earned in trading fees, never the liquidity: it keeps enough
 *    LP to hold all the liquidity added (in sqrt(k) units, the measure Tinyman itself keeps from
 *    falling), plus HARVEST_KEEP_BPS of the growth. What comes out is about half $QWOOP and half
 *    ALGO at the pool's price: the $QWOOP goes to the BurnVault, the ALGO to the treasury.
 *
 * Unchanged: anyone may poke once per POKE_INTERVAL rounds, from a top-level call in a group with
 * no other app call; the treasury takes `treasuryBps` of the new money (at most 50%); the caller
 * gets POKE_REWARD for the inner fees. Setup, once each and only by the creator: `setFactory`
 * (optional: the factory must name this app as its platform and share its BurnVault and Tinyman),
 * `setToken`. Then nobody has any power over this app: no update, no delete, no admin, and ALGO
 * only goes to the pool, the treasury, the BurnVault's opt-in or the caller's reward.
 */

const BPS: uint64 = 10_000
/** Most of the new money the treasury can ever take. */
const MAX_TREASURY_BPS: uint64 = 5_000
/** Most of a spend that can go to liquidity instead of the burn. */
const MAX_LP_BPS: uint64 = 5_000
/** Rounds between two pokes (~14 minutes at 2.8 s). */
const POKE_INTERVAL: uint64 = 300
/** Smallest spend, so pokes are not farmed for the reward. */
const MIN_SPEND: uint64 = 5_000_000
/** Paid to the caller: covers the inner transaction fees (up to ~15 with the op-ups), paid in the outer fee. */
const POKE_REWARD: uint64 = 30_000
/** Accept at least this share of the quoted Tinyman output. */
const POOL_MIN_OUT_BPS: uint64 = 9_800
/** Accept at least this share of the LP an add should give (the fee on the swapped half is ~0.15%). */
const LP_MIN_OUT_BPS: uint64 = 9_700
/** Tinyman v2 fee on the input, in bps, when the pool does not say. */
const DEFAULT_POOL_FEE_BPS: uint64 = 30
/** The anchor rises at most this much per poke (25%); it falls to the live reserve at once. */
const ANCHOR_STEP_BPS: uint64 = 2_500
/** The price may be at most this far from its average since the last observation (5%). */
const MAX_DEVIATION_BPS: uint64 = 500
/** The average must cover at least this long (10 minutes). */
const MIN_TWAP_SECONDS: uint64 = 600
/** `observe` may start a new average only once the last one is this old (1 hour). */
const OBSERVE_EVERY_SECONDS: uint64 = 3_600
/** Of the LP growth a harvest finds, this share stays in the pool for good. */
const HARVEST_KEEP_BPS: uint64 = 1_000

type TokenSet = { asset: uint64; lpAsset: uint64; pool: Account; anchor: uint64 }
type Observed = { cumulative: bytes; at: uint64 }
type Poked = {
  round: uint64
  treasuryCut: uint64
  spent: uint64
  burnSpend: uint64
  lpSpend: uint64
  lpAdded: uint64
  burned: uint64
  reward: uint64
}
type Harvested = { lpRemoved: uint64; algo: uint64; burned: uint64 }

function minU64(a: uint64, b: uint64): uint64 {
  return a < b ? a : b
}

/** btoi fails on more than 8 bytes, so an overflow aborts the call instead of wrapping. */
function toU64(v: biguint): uint64 {
  return op.btoi(Bytes(v))
}

function ceilDivBig(a: biguint, b: biguint): biguint {
  return (a + b - BigUint(1)) / b
}

/** floor(a * b / c) without 64-bit overflow. */
function mulDivFloor(a: uint64, b: uint64, c: uint64): uint64 {
  return toU64((BigUint(a) * BigUint(b)) / BigUint(c))
}

/** ceil(sqrt(v)), for a v below 2^128. */
function ceilSqrt(v: biguint): uint64 {
  const r: uint64 = toU64(op.bsqrt(v))
  return BigUint(r) * BigUint(r) < v ? r + 1 : r
}

/** 2^64, Tinyman's price scale (UQ64.64). */
function twoTo64(): biguint {
  return BigUint(Bytes.fromHex('010000000000000000'))
}

export class QwoopBuybackV2 extends Contract {
  treasury = GlobalState<Account>({ key: 'tr' })
  treasuryBps = GlobalState<uint64>({ key: 'tb' })
  lpBps = GlobalState<uint64>({ key: 'lb' })
  burnVault = GlobalState<Application>({ key: 'v' })
  tinyman = GlobalState<Application>({ key: 't' })
  /** The factory whose platform this app is (0 when none was set). */
  factory = GlobalState<Application>({ key: 'f' })
  /** $QWOOP's ASA id, and its Tinyman v2 LP token. */
  asset = GlobalState<uint64>({ key: 'a' })
  lpAsset = GlobalState<uint64>({ key: 'la' })
  tokenSet = GlobalState<boolean>({ key: 'ts', initialValue: false })
  /** ALGO set aside for buybacks (the treasury share of it is already paid). */
  budget = GlobalState<uint64>({ key: 'b', initialValue: 0 })
  lastPoke = GlobalState<uint64>({ key: 'lp', initialValue: 0 })
  /** The pool ALGO reserve the cap may use at most (see the header). */
  anchor = GlobalState<uint64>({ key: 'ar', initialValue: 0 })
  /** Tinyman's cumulative $QWOOP price (UQ64.64 × seconds) at the last observation, and when. */
  obsCumulative = GlobalState<bytes>({ key: 'oc' })
  obsAt = GlobalState<uint64>({ key: 'ot', initialValue: 0 })
  /** Liquidity added and locked, in sqrt(k) units: lp × sqrt(r1 × r2) / issued, rounded up. */
  lockedLiquidity = GlobalState<uint64>({ key: 'L', initialValue: 0 })
  totalSpent = GlobalState<uint64>({ key: 'sp', initialValue: 0 })
  totalBurned = GlobalState<uint64>({ key: 'br', initialValue: 0 })
  totalLpAdded = GlobalState<uint64>({ key: 'lpa', initialValue: 0 })
  totalHarvestedAlgo = GlobalState<uint64>({ key: 'ha', initialValue: 0 })

  @abimethod({ onCreate: 'require' })
  createApplication(treasury: Account, treasuryBps: uint64, lpBps: uint64, burnVault: Application, tinyman: Application): void {
    assert(treasury !== Global.zeroAddress, 'treasury required')
    assert(treasuryBps <= MAX_TREASURY_BPS, 'treasury share above 50%')
    assert(lpBps <= MAX_LP_BPS, 'liquidity share above 50%')
    assert(burnVault.id !== 0 && tinyman.id !== 0, 'apps required')
    this.treasury.value = treasury
    this.treasuryBps.value = treasuryBps
    this.lpBps.value = lpBps
    this.burnVault.value = burnVault
    this.tinyman.value = tinyman
    this.factory.value = Application(0)
    this.obsCumulative.value = Bytes('')
  }

  /** Once, by the creator: the factory whose platform this app is. */
  setFactory(factory: Application): void {
    assert(Txn.sender === Global.creatorAddress, 'creator only')
    assert(this.factory.value.id === 0, 'factory already set')
    const [platform, hasP] = op.AppGlobal.getExBytes(factory, Bytes('p'))
    assert(hasP && platform === Global.currentApplicationAddress.bytes, 'factory platform is not this app')
    const [vault, hasV] = op.AppGlobal.getExUint64(factory, Bytes('v'))
    const [tm, hasT] = op.AppGlobal.getExUint64(factory, Bytes('t'))
    assert(hasV && hasT && vault === this.burnVault.value.id && tm === this.tinyman.value.id, 'factory apps differ')
    this.factory.value = factory
  }

  /**
   * Once, by the creator: $QWOOP's ASA. Its Tinyman v2 pool must hold liquidity, and the BurnVault
   * must hold the ASA already. Opts this app into the ASA and the pool's LP token (the creator funds
   * the two 0.1 ALGO holdings before), and starts the anchor and the first observation.
   *
   * The pool must be deep enough for a poke to spend at all: the cap at the starting anchor (the
   * pool fee times half the ALGO reserve) must reach MIN_SPEND. Below that every poke would stop at
   * 'below minimum spend' until the anchor climbed, so the app refuses to start there (~3,334 ALGO
   * in the pool at Tinyman's 0.3%).
   */
  setToken(asset: Asset): void {
    assert(Txn.sender === Global.creatorAddress, 'creator only')
    assert(!this.tokenSet.value, 'token already set')
    assert(this.burnVault.value.address.isOptedIn(asset), 'the BurnVault does not hold this ASA')
    const tm = this.tinyman.value
    const pool = tinymanPoolAddress(tm.id, asset.id)
    const [lpId, hasLp] = op.AppLocal.getExUint64(pool, tm, Bytes('pool_token_asset_id'))
    const [issued] = op.AppLocal.getExUint64(pool, tm, Bytes('issued_pool_tokens'))
    assert(hasLp && issued > 0, 'pool has no liquidity')
    const [, algoReserve] = this.reserves(pool)
    assert(mulDivFloor(algoReserve, this.poolFeeBps(pool), 2 * BPS) >= MIN_SPEND, 'pool too small for a poke')
    const self = Global.currentApplicationAddress
    itxn.assetTransfer({ xferAsset: asset, assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
    itxn.assetTransfer({ xferAsset: Asset(lpId), assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
    this.asset.value = asset.id
    this.lpAsset.value = lpId
    this.tokenSet.value = true
    this.anchor.value = algoReserve
    this.observeNow(pool)
    emit<TokenSet>({ asset: asset.id, lpAsset: lpId, pool: pool, anchor: algoReserve })
  }

  // ------------------------------------------------------------ views

  /** ALGO this app can spend: balance above its minimum balance. */
  @readonly
  spendable(): uint64 {
    return this.free()
  }

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-buyback/2'
  }

  /** LP a harvest must leave here: enough to hold every unit of liquidity ever added. */
  @readonly
  lpToKeep(): uint64 {
    assert(this.tokenSet.value, 'token not set')
    return this.keepNow(this.pool())
  }

  // ------------------------------------------------------------ anyone

  /**
   * Starts a new price average, once the last one is OBSERVE_EVERY_SECONDS old (a poke starts one
   * too). When the price has trended away for a long time, pokes wait for this. Anyone may call.
   */
  observe(): void {
    assert(this.tokenSet.value, 'token not set')
    assert(Global.latestTimestamp >= this.obsAt.value + OBSERVE_EVERY_SECONDS, 'observed recently')
    this.observeNow(this.pool())
  }

  /** Burns $QWOOP and locks liquidity with the platform fees. Anyone may call. */
  poke(): void {
    assert(this.tokenSet.value, 'token not set')
    assert(Global.round >= this.lastPoke.value + POKE_INTERVAL, 'too soon')
    this.assertNoSwapAround()
    ensureBudget(2_800, OpUpFeeSource.GroupCredit)
    const self = Global.currentApplicationAddress
    const pool = this.pool()

    // 1. Pull the platform fees and split the new money.
    const factory = this.factory.value
    if (factory.id !== 0) {
      const [fees, hasFees] = op.AppGlobal.getExUint64(factory, Bytes('pf'))
      if (hasFees && fees > 0) abiCall<typeof QwoopFactoryV2.prototype.sweepPlatformFees>({ appId: factory, fee: 0 })
    }
    let treasuryCut: uint64 = 0
    const free = this.free()
    if (free > this.budget.value) {
      const fresh: uint64 = free - this.budget.value
      treasuryCut = mulDivFloor(fresh, this.treasuryBps.value, BPS)
      if (treasuryCut > 0) itxn.payment({ receiver: this.treasury.value, amount: treasuryCut, fee: 0 }).submit()
      this.budget.value += fresh - treasuryCut
    }
    assert(this.budget.value > POKE_REWARD, 'nothing to spend')
    const available: uint64 = this.budget.value - POKE_REWARD

    // 2. The price is where it has been, and the cap is the anchored one.
    this.assertPriceSane(pool)
    const [, algoReserve] = this.reserves(pool)
    const feeBps = this.poolFeeBps(pool)
    const capReserve = minU64(algoReserve, this.anchor.value)
    // at most reserve × fee / 2: the attacker's two fees always cost more than the price impact
    const spend = minU64(available, mulDivFloor(capReserve, feeBps, 2 * BPS))
    assert(spend >= MIN_SPEND, 'below minimum spend')
    const lpSpend = mulDivFloor(spend, this.lpBps.value, BPS)
    const burnSpend: uint64 = spend - lpSpend

    // 3. Buy $QWOOP for the burn, then add the liquidity.
    const before = this.free()
    const token = Asset(this.asset.value)
    if (burnSpend > 0) this.swapIn(pool, token, burnSpend, feeBps)
    let lpAdded: uint64 = 0
    if (lpSpend > 0) lpAdded = this.addLiquidity(pool, lpSpend)

    // 4. Every $QWOOP held here goes to the BurnVault.
    const burned = token.balance(self)
    if (burned > 0) {
      itxn.assetTransfer({ xferAsset: token, assetReceiver: this.burnVault.value.address, assetAmount: burned, fee: 0 }).submit()
    }

    // Book what actually left, then the reward.
    const after = this.free()
    const used: uint64 = before > after ? before - after : 0
    this.budget.value = this.budget.value > used + POKE_REWARD ? this.budget.value - used - POKE_REWARD : 0
    itxn.payment({ receiver: Txn.sender, amount: POKE_REWARD, fee: 0 }).submit()
    this.totalSpent.value += spend
    this.totalBurned.value += burned
    this.totalLpAdded.value += lpAdded
    this.lastPoke.value = Global.round

    // The anchor follows the pool, up by at most ANCHOR_STEP_BPS; the next average starts now.
    const [, reserveNow] = this.reserves(pool)
    const anchorUp: uint64 = this.anchor.value + mulDivFloor(this.anchor.value, ANCHOR_STEP_BPS, BPS)
    this.anchor.value = minU64(reserveNow, anchorUp)
    this.observeNow(pool)
    emit<Poked>({
      round: Global.round,
      treasuryCut: treasuryCut,
      spent: spend,
      burnSpend: burnSpend,
      lpSpend: lpSpend,
      lpAdded: lpAdded,
      burned: burned,
      reward: POKE_REWARD,
    })
  }

  /**
   * Takes the trading fees the locked LP earned, never the liquidity: keeps the LP that holds every
   * unit added (lpToKeep), removes the rest less HARVEST_KEEP_BPS of it, burns the $QWOOP that comes
   * out and pays the ALGO to the treasury. A top-level call with no other app call in the group,
   * while the price sits near its average. Anyone may call. Returns the LP removed.
   */
  harvest(): uint64 {
    assert(this.tokenSet.value, 'token not set')
    this.assertNoSwapAround()
    ensureBudget(1_400, OpUpFeeSource.GroupCredit)
    const pool = this.pool()
    this.assertPriceSane(pool)
    const self = Global.currentApplicationAddress
    const lp = Asset(this.lpAsset.value)
    const token = Asset(this.asset.value)
    const keep = this.keepNow(pool)
    const held = lp.balance(self)
    assert(held > keep, 'nothing to harvest')
    const excess: uint64 = held - keep
    const take: uint64 = excess - toU64(ceilDivBig(BigUint(excess) * BigUint(HARVEST_KEEP_BPS), BigUint(BPS)))
    assert(take > 0, 'nothing to harvest')

    const algoBefore = self.balance
    const tokensBefore = token.balance(self)
    itxn.submitGroup(
      itxn.assetTransfer({ xferAsset: lp, assetReceiver: pool, assetAmount: take, fee: 0 }),
      itxn.applicationCall({
        appId: this.tinyman.value,
        appArgs: [Bytes('remove_liquidity'), op.itob(0), op.itob(0)],
        accounts: [pool],
        // both assets: with only one, Tinyman v2 does a single-asset withdrawal (it swaps the other half)
        assets: [token, Asset(0)],
        fee: 0,
      }),
    )
    const algoOut: uint64 = self.balance - algoBefore
    const tokensOut: uint64 = token.balance(self) - tokensBefore

    // Everything still held is locked from now on, measured now (the kept share joins it).
    this.lockedLiquidity.value = this.liquidityOf(pool, held - take)
    if (tokensOut > 0) {
      itxn.assetTransfer({ xferAsset: token, assetReceiver: this.burnVault.value.address, assetAmount: tokensOut, fee: 0 }).submit()
    }
    if (algoOut > 0) itxn.payment({ receiver: this.treasury.value, amount: algoOut, fee: 0 }).submit()
    this.totalBurned.value += tokensOut
    this.totalHarvestedAlgo.value += algoOut
    emit<Harvested>({ lpRemoved: take, algo: algoOut, burned: tokensOut })
    return take
  }

  // ------------------------------------------------------------ internals

  private pool(): Account {
    return tinymanPoolAddress(this.tinyman.value.id, this.asset.value)
  }

  /** The pool's reserves: [$QWOOP (asset 1), ALGO (asset 2)]. */
  private reserves(pool: Account): [uint64, uint64] {
    const tm = this.tinyman.value
    const [r1, has1] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_1_reserves'))
    const [r2, has2] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_2_reserves'))
    assert(has1 && has2 && r1 > 0 && r2 > 0, 'pool reserves missing')
    return [r1, r2]
  }

  private issued(pool: Account): uint64 {
    const [issued, hasIssued] = op.AppLocal.getExUint64(pool, this.tinyman.value, Bytes('issued_pool_tokens'))
    assert(hasIssued && issued > 0, 'pool has no liquidity')
    return issued
  }

  private poolFeeBps(pool: Account): uint64 {
    const [feeShare, hasFee] = op.AppLocal.getExUint64(pool, this.tinyman.value, Bytes('total_fee_share'))
    return hasFee ? feeShare : DEFAULT_POOL_FEE_BPS
  }

  /** $QWOOP's spot price in ALGO, UQ64.64, as Tinyman computes it: r2 × 2^64 / r1. */
  private spot(pool: Account): biguint {
    const [r1, r2] = this.reserves(pool)
    return (BigUint(r2) * twoTo64()) / BigUint(r1)
  }

  /**
   * Tinyman's cumulative $QWOOP price brought up to this block: the stored value plus the current
   * price for the seconds since its last update (the reserves have not changed since: every trade
   * updates the cumulative first), with Tinyman's own formula.
   */
  private cumulativeNow(pool: Account): biguint {
    const tm = this.tinyman.value
    const [stored] = op.AppLocal.getExBytes(pool, tm, Bytes('asset_1_cumulative_price'))
    const [updatedAt, hasAt] = op.AppLocal.getExUint64(pool, tm, Bytes('cumulative_price_update_timestamp'))
    assert(hasAt, 'pool has no price oracle')
    const now = Global.latestTimestamp
    if (now <= updatedAt) return BigUint(stored)
    const [r1, r2] = this.reserves(pool)
    return BigUint(stored) + (BigUint(r2) * twoTo64() * BigUint(now - updatedAt)) / BigUint(r1)
  }

  private observeNow(pool: Account): void {
    const cumulative = this.cumulativeNow(pool)
    this.obsCumulative.value = Bytes(cumulative)
    this.obsAt.value = Global.latestTimestamp
    emit<Observed>({ cumulative: Bytes(cumulative), at: Global.latestTimestamp })
  }

  /** The spot price is within MAX_DEVIATION_BPS of its average since the last observation. */
  private assertPriceSane(pool: Account): void {
    const now = Global.latestTimestamp
    assert(now >= this.obsAt.value + MIN_TWAP_SECONDS, 'price average too short')
    const cumulative: biguint = this.cumulativeNow(pool)
    const twap: biguint = (cumulative - BigUint(this.obsCumulative.value)) / BigUint(now - this.obsAt.value)
    const spot: biguint = this.spot(pool)
    assert(spot * BigUint(BPS) <= twap * BigUint(BPS + MAX_DEVIATION_BPS), 'price above its average')
    assert(spot * BigUint(BPS) >= twap * BigUint(BPS - MAX_DEVIATION_BPS), 'price below its average')
  }

  /** Swaps `amount` ALGO for $QWOOP, accepting at least POOL_MIN_OUT_BPS of the quote. */
  private swapIn(pool: Account, token: Asset, amount: uint64, feeBps: uint64): void {
    const [tokenReserve, algoReserve] = this.reserves(pool)
    const net: uint64 = amount - mulDivFloor(amount, feeBps, BPS)
    const quoted = mulDivFloor(tokenReserve, net, algoReserve + net)
    const minOut = mulDivFloor(quoted, POOL_MIN_OUT_BPS, BPS)
    itxn.submitGroup(
      itxn.payment({ receiver: pool, amount: amount, fee: 0 }),
      itxn.applicationCall({
        appId: this.tinyman.value,
        appArgs: [Bytes('swap'), Bytes('fixed-input'), op.itob(minOut)],
        accounts: [pool],
        assets: [token],
        fee: 0,
      }),
    )
  }

  /**
   * Adds `amount` ALGO to the pool as a single-asset add and locks the LP it gives. The liquidity
   * it represents is counted at the pool's state after the add, rounded up. Returns the LP added.
   */
  private addLiquidity(pool: Account, amount: uint64): uint64 {
    const self = Global.currentApplicationAddress
    const lp = Asset(this.lpAsset.value)
    const [, algoReserve] = this.reserves(pool)
    // a single add of x ALGO gives about issued × x / (2 × reserve) LP, less the fee on half of x
    const expected = mulDivFloor(this.issued(pool), amount, 2 * algoReserve)
    const minOut = mulDivFloor(expected, LP_MIN_OUT_BPS, BPS)
    const lpBefore = lp.balance(self)
    itxn.submitGroup(
      itxn.payment({ receiver: pool, amount: amount, fee: 0 }),
      itxn.applicationCall({
        appId: this.tinyman.value,
        appArgs: [Bytes('add_liquidity'), Bytes('single'), op.itob(minOut > 0 ? minOut : 1)],
        accounts: [pool],
        assets: [lp],
        fee: 0,
      }),
    )
    const added: uint64 = lp.balance(self) - lpBefore
    assert(added > 0, 'no LP received')
    const [r1, r2] = this.reserves(pool)
    const liquidity = toU64(ceilDivBig(BigUint(added) * BigUint(ceilSqrt(BigUint(r1) * BigUint(r2))), BigUint(this.issued(pool))))
    this.lockedLiquidity.value += liquidity
    return added
  }

  /** lp × sqrt(r1 × r2) / issued, rounded up: the liquidity `lp` tokens hold now. */
  private liquidityOf(pool: Account, lp: uint64): uint64 {
    const [r1, r2] = this.reserves(pool)
    return toU64(ceilDivBig(BigUint(lp) * BigUint(ceilSqrt(BigUint(r1) * BigUint(r2))), BigUint(this.issued(pool))))
  }

  /** LP that holds the locked liquidity now: ceil(locked × issued / sqrt(r1 × r2)), sqrt rounded down. */
  private keepNow(pool: Account): uint64 {
    const [r1, r2] = this.reserves(pool)
    const rootK = toU64(op.bsqrt(BigUint(r1) * BigUint(r2)))
    return toU64(ceilDivBig(BigUint(this.lockedLiquidity.value) * BigUint(this.issued(pool)), BigUint(rootK)))
  }

  /** No swap can sit around a poke or a harvest in the same group: a sandwich has to bet across blocks. */
  private assertNoSwapAround(): void {
    assert(Global.callerApplicationId === 0, 'call it directly, not from an app')
    for (let i: uint64 = 0; i < Global.groupSize; i++) {
      if (i !== Txn.groupIndex && op.GTxn.typeEnum(i) === TransactionType.ApplicationCall) {
        assert(op.GTxn.applicationId(i) === Global.currentApplicationId, 'no other app call in the group')
      }
    }
  }

  private free(): uint64 {
    const self = Global.currentApplicationAddress
    return self.balance > self.minBalance ? self.balance - self.minBalance : 0
  }
}
