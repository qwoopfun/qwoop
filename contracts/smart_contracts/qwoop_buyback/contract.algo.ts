import {
  Account,
  Application,
  Asset,
  Bytes,
  Contract,
  Global,
  GlobalState,
  OpUpFeeSource,
  TransactionType,
  Txn,
  Uint64,
  abimethod,
  assert,
  emit,
  ensureBudget,
  itxn,
  op,
  readonly,
} from '@algorandfoundation/algorand-typescript'
import type { uint64 } from '@algorandfoundation/algorand-typescript'
import { abiCall } from '@algorandfoundation/algorand-typescript/arc4'
import { tinymanPoolAddress } from '../lib/tinyman.algo'
import type { QwoopFactory } from '../qwoop_factory/contract.algo'

/**
 * QwoopBuyback: the factory's platform account. It turns the platform's share of the fees into
 * $QWOOP and locks it forever in the BurnVault.
 *
 * - Anyone may call `poke`. It pulls the accrued platform fees from the factory, keeps
 *   `treasuryBps` of the new money for the treasury (fixed at creation, at most 50%), and spends
 *   the rest on $QWOOP: on the Qwoop curve while $QWOOP is on it, on its Tinyman v2 pool after.
 * - Every $QWOOP it holds goes to the BurnVault, which has no way out.
 * - One poke per POKE_INTERVAL rounds, and each spends at most a slice of the liquidity small
 *   enough that a sandwich costs the attacker more in fees than it earns: on the curve 1/200 of its
 *   ALGO reserve, virtual plus real (1% fee each way, even with the cashback paying back up to
 *   0.15% of each leg), or on the pool reserve × fee / 2, with the fee read from the pool at every
 *   poke (0.15% at Tinyman's 0.3%; nothing if the fee ever goes to 0).
 * - A poke is a top-level call in a group with no other app call, so no swap can wrap it in the
 *   same group.
 * - The caller gets POKE_REWARD, which covers the fees of the inner transactions.
 *
 * Setup, once each and only by the creator, right after deploy: `setFactory` (the factory must
 * name this app as its platform and share its BurnVault and Tinyman), then `setToken` with the
 * launch id of $QWOOP. After that nobody has any power over this app: no update, no delete, no
 * admin, and no code path sends ALGO anywhere but to the factory, the pool, the treasury or the
 * caller's reward.
 */

const BPS: uint64 = 10_000
/** Most of the new money the treasury can ever take. */
const MAX_TREASURY_BPS: uint64 = 5_000
/** Rounds between two pokes (~14 minutes at 2.8 s). */
const POKE_INTERVAL: uint64 = 300
/** Smallest buy, so pokes are not farmed for the reward. */
const MIN_SPEND: uint64 = 5_000_000
/** Paid to the caller: covers the inner transaction fees, which the caller pays in the outer fee. */
const POKE_REWARD: uint64 = 20_000
/**
 * On the curve, spend at most (virtual + real reserve) / CURVE_DIVISOR. A self-sandwich (buy, poke,
 * sell, in back-to-back groups) gains the poke's price move: about (1 + 0.995 / 200)^2 ≈ 1.0099 at
 * most. The round trip pays the 1% fee twice, and the cashback pays back at most 0.15% of each leg,
 * so the attacker keeps about 0.99 × 0.99 × 1.0099 × (1 + 2 × 0.0015) ≈ 0.993 of the stake: a loss.
 * At 100 the move would be ≈ 1.0199 and the same trip would end at ≈ 1.003, a profit.
 */
const CURVE_DIVISOR: uint64 = 200
/** Mirrors QwoopFactory. */
const VIRTUAL_ALGO: uint64 = 16_000_000_000
const WINDOW_ROUNDS: uint64 = 10
/** Accept at least this share of the quoted Tinyman output (rounding, fee changes). */
const POOL_MIN_OUT_BPS: uint64 = 9_800
/** Tinyman v2 fee on the input, in bps (pool total_fee_share; read from the pool when present). */
const DEFAULT_POOL_FEE_BPS: uint64 = 30

type Poked = {
  round: uint64
  treasuryCut: uint64
  spent: uint64
  onCurve: boolean
  burned: uint64
  reward: uint64
}

function minU64(a: uint64, b: uint64): uint64 {
  return a < b ? a : b
}

export class QwoopBuyback extends Contract {
  treasury = GlobalState<Account>({ key: 'tr' })
  treasuryBps = GlobalState<uint64>({ key: 'tb' })
  burnVault = GlobalState<Application>({ key: 'v' })
  tinyman = GlobalState<Application>({ key: 't' })
  factory = GlobalState<Application>({ key: 'f' })
  /** $QWOOP: its launch id in the factory and its ASA id. */
  launchId = GlobalState<uint64>({ key: 'li' })
  asset = GlobalState<uint64>({ key: 'a' })
  tokenSet = GlobalState<boolean>({ key: 'ts', initialValue: false })
  /** ALGO set aside for buybacks (the treasury share of it is already paid). */
  budget = GlobalState<uint64>({ key: 'b', initialValue: 0 })
  lastPoke = GlobalState<uint64>({ key: 'lp', initialValue: 0 })
  /** This app holds a $QWOOP balance box in the factory (bought on the curve, not claimed yet). */
  hasBox = GlobalState<boolean>({ key: 'hb', initialValue: false })
  totalSpent = GlobalState<uint64>({ key: 'sp', initialValue: 0 })
  totalBurned = GlobalState<uint64>({ key: 'br', initialValue: 0 })

  @abimethod({ onCreate: 'require' })
  createApplication(treasury: Account, treasuryBps: uint64, burnVault: Application, tinyman: Application): void {
    assert(treasury !== Global.zeroAddress, 'treasury required')
    assert(treasuryBps <= MAX_TREASURY_BPS, 'treasury share above 50%')
    assert(burnVault.id !== 0 && tinyman.id !== 0, 'apps required')
    this.treasury.value = treasury
    this.treasuryBps.value = treasuryBps
    this.burnVault.value = burnVault
    this.tinyman.value = tinyman
    this.factory.value = Application(0)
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

  /** Once, by the creator: the launch id of $QWOOP in the factory. */
  setToken(launchId: uint64): void {
    assert(Txn.sender === Global.creatorAddress, 'creator only')
    assert(this.factory.value.id !== 0, 'factory not set')
    assert(!this.tokenSet.value, 'token already set')
    const curve = abiCall<typeof QwoopFactory.prototype.getCurve>({ appId: this.factory.value, args: [launchId], fee: 0 }).returnValue
    this.launchId.value = launchId
    this.asset.value = curve.asset
    this.tokenSet.value = true
  }

  /** ALGO this app can spend: balance above its minimum balance. */
  @readonly
  spendable(): uint64 {
    return this.free()
  }

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-buyback/1'
  }

  /** Buys $QWOOP with the platform fees and locks it in the BurnVault. Anyone may call. */
  poke(): void {
    assert(this.tokenSet.value, 'token not set')
    assert(Global.round >= this.lastPoke.value + POKE_INTERVAL, 'too soon')
    // no swap before or after a poke in the same group: a sandwich has to bet across blocks
    assert(Global.callerApplicationId === 0, 'call it directly, not from an app')
    for (let i: uint64 = 0; i < Global.groupSize; i++) {
      if (i !== Txn.groupIndex && op.GTxn.typeEnum(i) === TransactionType.ApplicationCall) {
        assert(op.GTxn.applicationId(i) === Global.currentApplicationId, 'no other app call in the group')
      }
    }
    ensureBudget(1_400, OpUpFeeSource.GroupCredit)
    const factory = this.factory.value
    const self = Global.currentApplicationAddress

    // 1. Pull the platform fees and split the new money.
    const [fees, hasFees] = op.AppGlobal.getExUint64(factory, Bytes('pf'))
    if (hasFees && fees > 0) {
      abiCall<typeof QwoopFactory.prototype.sweepPlatformFees>({ appId: factory, fee: 0 })
    }
    let treasuryCut: uint64 = 0
    const free = this.free()
    if (free > this.budget.value) {
      const fresh: uint64 = free - this.budget.value
      treasuryCut = (fresh * this.treasuryBps.value) / BPS
      if (treasuryCut > 0) itxn.payment({ receiver: this.treasury.value, amount: treasuryCut, fee: 0 }).submit()
      this.budget.value += fresh - treasuryCut
    }
    assert(this.budget.value > POKE_REWARD, 'nothing to spend')
    const available: uint64 = this.budget.value - POKE_REWARD

    // 2. Buy $QWOOP where it trades.
    const launchId = this.launchId.value
    const token = Asset(this.asset.value)
    const curve = abiCall<typeof QwoopFactory.prototype.getCurve>({ appId: factory, args: [launchId], fee: 0 }).returnValue
    const before = this.free()
    let spent: uint64 = 0
    let onCurve = false
    if (!curve.graduated) {
      assert(!curve.completed, 'waiting for graduation')
      assert(Global.round - curve.launchRound >= WINDOW_ROUNDS, 'window open')
      // the first buy also pays the balance box in the factory: it comes out of the budget too
      const boxCost: uint64 = this.hasBox.value
        ? 0
        : abiCall<typeof QwoopFactory.prototype.holderBoxMbr>({ appId: factory, fee: 0 }).returnValue
      assert(available > boxCost, 'nothing to spend')
      const spend = minU64(available - boxCost, (VIRTUAL_ALGO + curve.realAlgo) / CURVE_DIVISOR)
      assert(spend >= MIN_SPEND, 'below minimum buy')
      abiCall<typeof QwoopFactory.prototype.buy>({
        appId: factory,
        args: [itxn.payment({ receiver: factory.address, amount: spend + boxCost, fee: 0 }), launchId, Uint64(0)],
        fee: 0,
      })
      this.hasBox.value = true
      spent = spend
      onCurve = true
    } else {
      // after graduation: take what was bought on the curve as the ASA, then buy on the pool
      // the opt-in raises this app's minimum balance: it comes out of the budget too
      let optInCost: uint64 = 0
      if (!self.isOptedIn(token)) {
        optInCost = Global.assetOptInMinBalance
        assert(available > optInCost, 'nothing to spend')
        itxn.assetTransfer({ xferAsset: token, assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
      }
      if (this.hasBox.value) {
        abiCall<typeof QwoopFactory.prototype.claimTokens>({ appId: factory, args: [launchId, self], fee: 0 })
        this.hasBox.value = false
      }
      const tm = this.tinyman.value
      const pool = tinymanPoolAddress(tm.id, token.id)
      const [algoReserve] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_2_reserves'))
      const [tokenReserve] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_1_reserves'))
      const [feeShare, hasFee] = op.AppLocal.getExUint64(pool, tm, Bytes('total_fee_share'))
      const feeBps: uint64 = hasFee ? feeShare : DEFAULT_POOL_FEE_BPS
      // at most reserve × fee / 2: the attacker's two fees always cost more than the price impact
      const [capHi, capLo] = op.mulw(algoReserve, feeBps)
      const spend = minU64(available - optInCost, op.divw(capHi, capLo, 2 * BPS))
      if (spend >= MIN_SPEND) {
        const net: uint64 = spend - (spend * feeBps) / BPS
        const [hi, lo] = op.mulw(tokenReserve, net)
        const quoted = op.divw(hi, lo, algoReserve + net)
        const minOut: uint64 = (quoted / BPS) * POOL_MIN_OUT_BPS
        itxn.submitGroup(
          itxn.payment({ receiver: pool, amount: spend, fee: 0 }),
          itxn.applicationCall({
            appId: tm,
            appArgs: [Bytes('swap'), Bytes('fixed-input'), op.itob(minOut)],
            accounts: [pool],
            assets: [token],
            fee: 0,
          }),
        )
        spent = spend
      }
    }

    // 3. Lock every $QWOOP held here, forever.
    let burned: uint64 = 0
    if (self.isOptedIn(token)) {
      burned = token.balance(self)
      if (burned > 0) {
        itxn.assetTransfer({ xferAsset: token, assetReceiver: this.burnVault.value.address, assetAmount: burned, fee: 0 }).submit()
      }
    }
    assert(spent > 0 || burned > 0, 'nothing to do')

    // Book what actually left (spend, box and opt-in MBR, minus any refund), then the reward: only a
    // poke that bought pays it, so $QWOOP dust sent here cannot farm it
    const reward: uint64 = spent > 0 ? POKE_REWARD : 0
    const after = this.free()
    const used: uint64 = before > after ? before - after : 0
    this.budget.value = this.budget.value > used + reward ? this.budget.value - used - reward : 0
    if (reward > 0) itxn.payment({ receiver: Txn.sender, amount: reward, fee: 0 }).submit()
    this.totalSpent.value += spent
    this.totalBurned.value += burned
    this.lastPoke.value = Global.round
    emit<Poked>({ round: Global.round, treasuryCut: treasuryCut, spent: spent, onCurve: onCurve, burned: burned, reward: reward })
  }

  private free(): uint64 {
    const self = Global.currentApplicationAddress
    return self.balance > self.minBalance ? self.balance - self.minBalance : 0
  }
}
