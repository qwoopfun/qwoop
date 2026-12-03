import {
  Account,
  Application,
  Asset,
  BigUint,
  BoxMap,
  Bytes,
  Contract,
  Global,
  GlobalState,
  Txn,
  abimethod,
  assert,
  clone,
  emit,
  gtxn,
  itxn,
  op,
  readonly,
} from '@algorandfoundation/algorand-typescript'
import type { biguint, bytes, uint64 } from '@algorandfoundation/algorand-typescript'
import { sizeOf } from '@algorandfoundation/algorand-typescript/arc4'

/**
 * QwoopFactory, curve phase.
 *
 * One immutable application for every token (docs/RULES.md):
 *  - `launch` creates the ASA with every role empty and the whole supply held here;
 *  - `buy` / `sell` trade on a constant-product curve with a virtual ALGO reserve;
 *  - balances live in boxes until graduation (decided 3 Dec: no opt-in on the curve);
 *  - fees accrue here and are paid out only to fixed destinations (creator, platform).
 *
 * The math mirrors packages/curve exactly; tests compare both on random inputs.
 * No update, no delete, no admin. Graduation and the $QWOOP buyback come in a later version
 * of this file, before any deploy.
 */

// ---------------------------------------------------------------- parameters (mirror packages/curve DEFAULT_*)

const SUPPLY: uint64 = 1_000_000_000_000_000 // 1B tokens, 6 decimals
const DECIMALS: uint64 = 6
const VIRTUAL_ALGO: uint64 = 16_000_000_000 // 16,000 ALGO
const TARGET_ALGO: uint64 = 40_000_000_000 // 40,000 ALGO
/** ceil(SUPPLY * VIRTUAL / (VIRTUAL + TARGET)); a test checks it against packages/curve. */
const GRADUATION_RESERVE: uint64 = 285_714_285_714_286

const BPS: uint64 = 10_000
const FEE_BPS: uint64 = 100
const CREATOR_SHARE_BPS: uint64 = 6_000
const PLATFORM_SHARE_BPS: uint64 = 3_000

const SNIPE_START_BPS: uint64 = 9_000
const SNIPE_DECAY_ROUNDS: uint64 = 10

/** Creator's first buy in the launch group: at most 2% of supply, locked (not sellable on the curve). */
const CREATOR_BUY_CAP: uint64 = SUPPLY / 50
/** In the first 30 rounds (~84 s) no address may hold more than 2% of supply. */
const EARLY_ROUNDS: uint64 = 30
const EARLY_WALLET_CAP: uint64 = SUPPLY / 50

/** Anti-spam launch fee, to the platform. */
const LAUNCH_FEE: uint64 = 10_000_000 // 10 ALGO

// Box MBR: 2,500 + 400 x (key + value) microAlgo
const BOX_FLAT_MBR: uint64 = 2_500
const BOX_BYTE_MBR: uint64 = 400

// ---------------------------------------------------------------- types

export type CurveData = {
  creator: Account
  launchRound: uint64
  /** Real ALGO on the curve (excludes fees and the liquidity fund). */
  realAlgo: uint64
  /** Tokens still held by the curve. */
  tokenReserve: uint64
  /** Accrued, unclaimed creator fees in microAlgo. */
  creatorFees: uint64
  /** 10% of fees plus every anti-snipe fee; goes into the pool at graduation. */
  liquidityFund: uint64
  /** Creator's first buy, released after graduation. */
  creatorLocked: uint64
  completed: boolean
}

// ARC-28 events, read by the indexer
type Launched = { asset: uint64; creator: Account; creatorTokens: uint64; round: uint64 }
type Traded = {
  asset: uint64
  trader: Account
  isBuy: boolean
  algo: uint64
  tokens: uint64
  feeCreator: uint64
  feePlatform: uint64
  feeLiquidity: uint64
  snipeFee: uint64
  realAlgo: uint64
  tokenReserve: uint64
}
type CurveCompleted = { asset: uint64; realAlgo: uint64; tokenReserve: uint64; liquidityFund: uint64 }
type CreatorClaimed = { asset: uint64; creator: Account; amount: uint64 }
type PlatformSwept = { platform: Account; amount: uint64 }

// ---------------------------------------------------------------- math helpers (biguint where products can exceed 64 bits)

function toU64(v: biguint): uint64 {
  // btoi fails on more than 8 bytes, so an overflow aborts the call instead of wrapping.
  return op.btoi(Bytes(v))
}

function ceilDivBig(a: biguint, b: biguint): biguint {
  return (a + b - BigUint(1)) / b
}

function bpsCeil(amount: uint64, bps: uint64): uint64 {
  return toU64(ceilDivBig(BigUint(amount) * BigUint(bps), BigUint(BPS)))
}

export function snipeBps(roundsSinceLaunch: uint64): uint64 {
  if (roundsSinceLaunch <= 1) return SNIPE_START_BPS
  const decayed: uint64 = roundsSinceLaunch - 1
  if (decayed >= SNIPE_DECAY_ROUNDS) return 0
  return (SNIPE_START_BPS * (SNIPE_DECAY_ROUNDS - decayed)) / SNIPE_DECAY_ROUNDS
}

// ---------------------------------------------------------------- contract

export class QwoopFactory extends Contract {
  /** Platform treasury (a Falcon account). Fixed at deploy, never changeable. */
  platform = GlobalState<Account>({ key: 'p' })
  /** BurnVault application. Fixed at deploy. */
  burnVault = GlobalState<Application>({ key: 'v' })
  /** Accrued platform fees in microAlgo. */
  platformFees = GlobalState<uint64>({ key: 'pf', initialValue: 0 })
  /** Everything this app owes (curves, fees, funds), in microAlgo. Checked against the balance after every call. */
  liabilities = GlobalState<uint64>({ key: 'l', initialValue: 0 })
  launches = GlobalState<uint64>({ key: 'n', initialValue: 0 })

  curves = BoxMap<uint64, CurveData>({ keyPrefix: 'c' })
  /** key: asset id (8 bytes) + holder address (32 bytes) */
  balances = BoxMap<bytes, uint64>({ keyPrefix: 'b' })

  @abimethod({ onCreate: 'require' })
  createApplication(platform: Account, burnVault: Application): void {
    assert(platform !== Global.zeroAddress, 'platform required')
    this.platform.value = platform
    this.burnVault.value = burnVault
  }

  // ------------------------------------------------------------ views

  @readonly
  curveBoxMbr(): uint64 {
    return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + sizeOf<CurveData>())
  }

  @readonly
  holderBoxMbr(): uint64 {
    return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + 32 + 8)
  }

  /** Exact payment `launch` expects. */
  @readonly
  launchCost(creatorBuyAlgo: uint64): uint64 {
    return LAUNCH_FEE + Global.assetCreateMinBalance + this.curveBoxMbr() + creatorBuyAlgo
  }

  @readonly
  getCurve(asset: Asset): CurveData {
    assert(this.curves(asset.id).exists, 'unknown token')
    return this.curves(asset.id).value
  }

  @readonly
  balanceOf(asset: Asset, holder: Account): uint64 {
    return this.balances(this.holderKey(asset, holder)).get({ default: 0 })
  }

  // ------------------------------------------------------------ launch

  /**
   * Creates the token and its curve. Optionally the creator buys up to 2% of supply in the
   * same call, without anti-snipe fee; those tokens are locked until after graduation.
   * `pay` must be exactly launchCost(creatorBuyAlgo).
   */
  launch(
    pay: gtxn.PaymentTxn,
    name: string,
    unitName: string,
    url: string,
    metadataHash: bytes<32>,
    creatorBuyAlgo: uint64,
  ): uint64 {
    this.checkPayment(pay)
    assert(pay.amount === this.launchCost(creatorBuyAlgo), 'wrong launch payment')

    const created = itxn
      .assetConfig({
        total: SUPPLY,
        decimals: DECIMALS,
        assetName: name,
        unitName: unitName,
        url: url,
        metadataHash: metadataHash,
        defaultFrozen: false,
        manager: Global.zeroAddress,
        reserve: Global.zeroAddress,
        freeze: Global.zeroAddress,
        clawback: Global.zeroAddress,
        fee: 0,
      })
      .submit().createdAsset

    let curve: CurveData = {
      creator: Txn.sender,
      launchRound: Global.round,
      realAlgo: 0,
      tokenReserve: SUPPLY,
      creatorFees: 0,
      liquidityFund: 0,
      creatorLocked: 0,
      completed: false,
    }
    this.platformFees.value += LAUNCH_FEE
    this.liabilities.value += LAUNCH_FEE

    if (creatorBuyAlgo > 0) {
      const q = this.quoteBuyInternal(curve, creatorBuyAlgo, 0)
      assert(q.refund === 0, 'creator buy too large')
      assert(q.tokensOut <= CREATOR_BUY_CAP, 'creator buy above 2% of supply')
      curve = this.applyBuy(curve, q)
      curve.creatorLocked = q.tokensOut
      this.emitTraded(created, Txn.sender, true, q.algoSpent, q.tokensOut, q, curve)
    }

    this.curves(created.id).value = clone(curve)
    this.launches.value += 1
    emit<Launched>({ asset: created.id, creator: Txn.sender, creatorTokens: curve.creatorLocked, round: Global.round })
    this.checkSolvency()
    return created.id
  }

  // ------------------------------------------------------------ trading

  /**
   * Buys on the curve. On the first buy of a token the holder pays the balance box MBR,
   * taken from `pay` and returned when the balance goes back to zero.
   */
  buy(pay: gtxn.PaymentTxn, asset: Asset, minTokensOut: uint64): uint64 {
    this.checkPayment(pay)
    let curve = this.loadOpenCurve(asset)
    const key = this.holderKey(asset, Txn.sender)
    const box = this.balances(key)

    let algoIn: uint64 = pay.amount
    let balance: uint64 = 0
    if (box.exists) {
      balance = box.value
    } else {
      assert(algoIn > this.holderBoxMbr(), 'payment must cover the balance box')
      algoIn = algoIn - this.holderBoxMbr()
    }

    const elapsed: uint64 = Global.round - curve.launchRound
    const q = this.quoteBuyInternal(curve, algoIn, snipeBps(elapsed))
    assert(q.tokensOut >= minTokensOut, 'slippage')

    balance = balance + q.tokensOut
    if (elapsed < EARLY_ROUNDS) assert(balance <= EARLY_WALLET_CAP, 'early wallet cap')

    curve = this.applyBuy(curve, q)
    box.value = balance
    this.emitTraded(asset, Txn.sender, true, q.algoSpent, q.tokensOut, q, curve)

    if (q.completesCurve) {
      curve.completed = true
      emit<CurveCompleted>({
        asset: asset.id,
        realAlgo: curve.realAlgo,
        tokenReserve: curve.tokenReserve,
        liquidityFund: curve.liquidityFund,
      })
    }
    this.curves(asset.id).value = clone(curve)

    if (q.refund > 0) this.payTo(Txn.sender, q.refund)
    this.checkSolvency()
    return q.tokensOut
  }

  /** Sells back to the curve. Selling the whole balance deletes the box and returns its MBR. */
  sell(asset: Asset, tokensIn: uint64, minAlgoOut: uint64): uint64 {
    let curve = this.loadOpenCurve(asset)
    assert(tokensIn > 0, 'zero amount')
    const key = this.holderKey(asset, Txn.sender)
    const box = this.balances(key)
    assert(box.exists, 'no balance')
    const balance = box.value
    assert(tokensIn <= balance, 'insufficient balance')

    const newY: uint64 = curve.tokenReserve + tokensIn
    assert(newY <= SUPPLY, 'sell exceeds circulating')
    const x: uint64 = VIRTUAL_ALGO + curve.realAlgo
    const k: biguint = BigUint(x) * BigUint(curve.tokenReserve)
    const newX = toU64(ceilDivBig(k, BigUint(newY)))
    const gross: uint64 = x - newX
    assert(gross > 0, 'amount too small')
    assert(gross <= curve.realAlgo, 'reserve underflow')

    const fee = bpsCeil(gross, FEE_BPS)
    const algoOut: uint64 = gross - fee
    assert(algoOut >= minAlgoOut, 'slippage')
    const split = this.splitFee(fee)

    curve.realAlgo = curve.realAlgo - gross
    curve.tokenReserve = newY
    curve.creatorFees += split.creator
    curve.liquidityFund += split.liquidity
    this.platformFees.value += split.platform
    // reserve shrinks by gross; fee stays as a liability; algoOut leaves
    this.liabilities.value = this.liabilities.value - algoOut

    let payout: uint64 = algoOut
    if (tokensIn === balance) {
      box.delete()
      payout += this.holderBoxMbr()
    } else {
      box.value = balance - tokensIn
    }

    this.curves(asset.id).value = clone(curve)
    emit<Traded>({
      asset: asset.id,
      trader: Txn.sender,
      isBuy: false,
      algo: algoOut,
      tokens: tokensIn,
      feeCreator: split.creator,
      feePlatform: split.platform,
      feeLiquidity: split.liquidity,
      snipeFee: 0,
      realAlgo: curve.realAlgo,
      tokenReserve: curve.tokenReserve,
    })
    this.payTo(Txn.sender, payout)
    this.checkSolvency()
    return algoOut
  }

  // ------------------------------------------------------------ payouts (fixed destinations only)

  /** Pays the creator's accrued fees in ALGO. Anyone may call; the money only goes to the creator. */
  claimCreatorFees(asset: Asset): uint64 {
    assert(this.curves(asset.id).exists, 'unknown token')
    const curve = clone(this.curves(asset.id).value)
    const amount = curve.creatorFees
    assert(amount > 0, 'nothing to claim')
    curve.creatorFees = 0
    this.curves(asset.id).value = clone(curve)
    this.liabilities.value = this.liabilities.value - amount
    this.payTo(curve.creator, amount)
    emit<CreatorClaimed>({ asset: asset.id, creator: curve.creator, amount: amount })
    this.checkSolvency()
    return amount
  }

  /**
   * Pays accrued platform fees to the fixed platform account. Anyone may call.
   * TODO before deploy: route the buyback share to `poke` ($QWOOP buy and burn), per the final rules.
   */
  sweepPlatformFees(): uint64 {
    const amount = this.platformFees.value
    assert(amount > 0, 'nothing to sweep')
    this.platformFees.value = 0
    this.liabilities.value = this.liabilities.value - amount
    this.payTo(this.platform.value, amount)
    emit<PlatformSwept>({ platform: this.platform.value, amount: amount })
    this.checkSolvency()
    return amount
  }

  // ------------------------------------------------------------ internals

  private checkPayment(pay: gtxn.PaymentTxn): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'payment must go to the factory')
    assert(pay.sender === Txn.sender, 'payment must come from the caller')
    assert(pay.rekeyTo === Global.zeroAddress, 'no rekey')
    assert(pay.closeRemainderTo === Global.zeroAddress, 'no close')
  }

  private holderKey(asset: Asset, holder: Account): bytes {
    return op.itob(asset.id).concat(holder.bytes)
  }

  private loadOpenCurve(asset: Asset): CurveData {
    assert(this.curves(asset.id).exists, 'unknown token')
    const curve = clone(this.curves(asset.id).value)
    assert(!curve.completed, 'curve complete')
    return curve
  }

  private splitFee(fee: uint64): { creator: uint64; platform: uint64; liquidity: uint64 } {
    const creator: uint64 = (fee * CREATOR_SHARE_BPS) / BPS
    const platform: uint64 = (fee * PLATFORM_SHARE_BPS) / BPS
    return { creator: creator, platform: platform, liquidity: fee - creator - platform }
  }

  private quoteBuyInternal(curve: CurveData, algoIn: uint64, snipe: uint64): BuyQuote {
    assert(algoIn > 0, 'zero amount')
    assert(curve.tokenReserve > GRADUATION_RESERVE, 'curve complete')
    const x: uint64 = VIRTUAL_ALGO + curve.realAlgo
    const k: biguint = BigUint(x) * BigUint(curve.tokenReserve)

    let gross: uint64 = algoIn
    let fee = bpsCeil(gross, FEE_BPS)
    let snipeFee = bpsCeil(gross, snipe)
    assert(fee + snipeFee < gross, 'amount too small to cover fees')
    let net: uint64 = gross - fee - snipeFee

    let newY = toU64(ceilDivBig(k, BigUint(x + net)))
    let completes = false
    if (newY <= GRADUATION_RESERVE) {
      completes = true
      newY = GRADUATION_RESERVE
      const netNeeded: uint64 = toU64(ceilDivBig(k, BigUint(GRADUATION_RESERVE))) - x
      const keep: uint64 = BPS - FEE_BPS - snipe
      gross = toU64(ceilDivBig(BigUint(netNeeded) * BigUint(BPS), BigUint(keep)))
      while (gross - bpsCeil(gross, FEE_BPS) - bpsCeil(gross, snipe) < netNeeded) {
        gross += 1
      }
      assert(gross <= algoIn, 'internal: gross above input')
      fee = bpsCeil(gross, FEE_BPS)
      snipeFee = bpsCeil(gross, snipe)
      net = gross - fee - snipeFee
    }

    const tokensOut: uint64 = curve.tokenReserve - newY
    assert(tokensOut > 0, 'amount too small')
    return {
      tokensOut: tokensOut,
      algoSpent: gross,
      refund: algoIn - gross,
      netAlgo: net,
      fee: fee,
      snipeFee: snipeFee,
      newReserve: newY,
      completesCurve: completes,
    }
  }

  private applyBuy(curve: CurveData, q: BuyQuote): CurveData {
    const split = this.splitFee(q.fee)
    curve.realAlgo += q.netAlgo
    curve.tokenReserve = q.newReserve
    curve.creatorFees += split.creator
    curve.liquidityFund += split.liquidity + q.snipeFee
    this.platformFees.value += split.platform
    this.liabilities.value += q.algoSpent
    return curve
  }

  private emitTraded(asset: Asset, trader: Account, isBuy: boolean, algo: uint64, tokens: uint64, q: BuyQuote, curve: CurveData): void {
    const split = this.splitFee(q.fee)
    emit<Traded>({
      asset: asset.id,
      trader: trader,
      isBuy: isBuy,
      algo: algo,
      tokens: tokens,
      feeCreator: split.creator,
      feePlatform: split.platform,
      feeLiquidity: split.liquidity,
      snipeFee: q.snipeFee,
      realAlgo: curve.realAlgo,
      tokenReserve: curve.tokenReserve,
    })
  }

  private payTo(receiver: Account, amount: uint64): void {
    itxn
      .payment({
        receiver: receiver,
        amount: amount,
        fee: 0,
      })
      .submit()
  }

  /** Defense in depth: the app must always hold at least what it owes, above its minimum balance. */
  private checkSolvency(): void {
    const self = Global.currentApplicationAddress
    assert(self.balance >= self.minBalance, 'below minimum balance')
    assert(self.balance - self.minBalance >= this.liabilities.value, 'insolvent')
  }
}

type BuyQuote = {
  tokensOut: uint64
  algoSpent: uint64
  refund: uint64
  netAlgo: uint64
  fee: uint64
  snipeFee: uint64
  newReserve: uint64
  completesCurve: boolean
}
