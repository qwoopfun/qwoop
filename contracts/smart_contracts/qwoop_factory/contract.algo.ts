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
 *  - the first WINDOW_ROUNDS rounds are the Qwoop Window (§4): buys are deposits, and all
 *    deposits execute as one buy on the fresh curve, so everyone in the window pays the same price;
 *  - after the window, `buy` / `sell` trade on a constant-product curve with a virtual ALGO reserve;
 *  - balances live in boxes until graduation (no opt-in on the curve);
 *  - fees accrue here and are paid out only to fixed destinations (creator, platform).
 *
 * The math mirrors packages/curve exactly; tests compare both on random inputs.
 * No update, no delete, no admin. Graduation and the $QWOOP buyback come in a later version
 * of this file, before any deploy.
 */

// ---------------------------------------------------------------- parameters (mirror packages/curve)

const SUPPLY: uint64 = 1_000_000_000_000_000 // 1B tokens, 6 decimals
const DECIMALS: uint64 = 6
const VIRTUAL_ALGO: uint64 = 16_000_000_000 // 16,000 ALGO
/** ceil(SUPPLY * VIRTUAL / (VIRTUAL + 40,000 ALGO)); a test checks it against packages/curve. */
const GRADUATION_RESERVE: uint64 = 285_714_285_714_286

const BPS: uint64 = 10_000
const FEE_BPS: uint64 = 100
const CREATOR_SHARE_BPS: uint64 = 6_000
const PLATFORM_SHARE_BPS: uint64 = 3_000

/** Rounds the window stays open, counting the launch round (~28 s). */
const WINDOW_ROUNDS: uint64 = 10
/** Largest total deposit per wallet in the window: the cost of 2% of supply on the fresh curve (windowWalletCap). */
const WINDOW_WALLET_CAP: uint64 = 329_828_901
/** Smallest single deposit (0.1 ALGO), against dust and box spam. */
const MIN_WINDOW_DEPOSIT: uint64 = 100_000

/** Anti-spam launch fee, to the platform. */
const LAUNCH_FEE: uint64 = 10_000_000 // 10 ALGO

// Box MBR: 2,500 + 400 x (key + value) microAlgo
const BOX_FLAT_MBR: uint64 = 2_500
const BOX_BYTE_MBR: uint64 = 400

// ---------------------------------------------------------------- types

export type CurveData = {
  creator: Account
  launchRound: uint64
  /** The window has been executed (kept apart from `completed`: adjacent bools break the emulator's decoder). */
  settled: boolean
  /** Real ALGO on the curve (excludes fees and the liquidity fund). */
  realAlgo: uint64
  /** Tokens still held by the curve. */
  tokenReserve: uint64
  /** Accrued, unclaimed creator fees in microAlgo. */
  creatorFees: uint64
  /** 10% of fees plus the window's refund dust; goes into the pool at graduation. */
  liquidityFund: uint64
  /** Creator's tokens from the window, released after graduation. */
  creatorLocked: uint64
  /** Sum of all window deposits (net of box MBR). */
  windowDeposits: uint64
  /** Tokens bought when the window settled, owed pro-rata to depositors. */
  windowTokens: uint64
  /** ALGO refunded when the window settled (overshoot), owed pro-rata to depositors. */
  windowRefund: uint64
  /** Deposits already claimed. */
  windowClaimed: uint64
  /** Refunds already paid out. */
  windowRefundPaid: uint64
  completed: boolean
}

// ARC-28 events, read by the indexer
type Launched = { asset: uint64; creator: Account; creatorDeposit: uint64; round: uint64 }
type Deposited = { asset: uint64; depositor: Account; amount: uint64; walletTotal: uint64; windowTotal: uint64 }
type WindowSettled = {
  asset: uint64
  deposits: uint64
  algoSpent: uint64
  tokens: uint64
  refund: uint64
  feeCreator: uint64
  feePlatform: uint64
  feeLiquidity: uint64
  realAlgo: uint64
  tokenReserve: uint64
}
type WindowClaimed = { asset: uint64; holder: Account; deposit: uint64; tokens: uint64; refund: uint64; locked: boolean }
type Traded = {
  asset: uint64
  trader: Account
  isBuy: boolean
  algo: uint64
  tokens: uint64
  feeCreator: uint64
  feePlatform: uint64
  feeLiquidity: uint64
  realAlgo: uint64
  tokenReserve: uint64
}
type CurveCompleted = { asset: uint64; realAlgo: uint64; tokenReserve: uint64; liquidityFund: uint64 }
type CreatorClaimed = { asset: uint64; creator: Account; amount: uint64 }
type PlatformSwept = { platform: Account; amount: uint64 }

type BuyQuote = {
  tokensOut: uint64
  algoSpent: uint64
  refund: uint64
  netAlgo: uint64
  fee: uint64
  newReserve: uint64
  completesCurve: boolean
}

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

/** MBR of the curve box of one token. */
function curveBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + sizeOf<CurveData>())
}

/** MBR of one balance box or one deposit box (same size: prefix + asset id + address, uint64 value). */
function holderBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + 32 + 8)
}

function launchCost(creatorDeposit: uint64): uint64 {
  let cost: uint64 = LAUNCH_FEE + Global.assetCreateMinBalance + curveBoxMbr()
  if (creatorDeposit > 0) cost += holderBoxMbr() + creatorDeposit
  return cost
}

/** floor(a * b / c) without 64-bit overflow. */
function mulDivFloor(a: uint64, b: uint64, c: uint64): uint64 {
  return toU64((BigUint(a) * BigUint(b)) / BigUint(c))
}

// ---------------------------------------------------------------- contract

export class QwoopFactory extends Contract {
  /** Platform treasury (a Falcon account). Fixed at deploy, never changeable. */
  platform = GlobalState<Account>({ key: 'p' })
  /** BurnVault application. Fixed at deploy. */
  burnVault = GlobalState<Application>({ key: 'v' })
  /** Accrued platform fees in microAlgo. */
  platformFees = GlobalState<uint64>({ key: 'pf', initialValue: 0 })
  /** Everything this app owes (curves, fees, funds, unsettled deposits), in microAlgo. Checked after every call. */
  liabilities = GlobalState<uint64>({ key: 'l', initialValue: 0 })
  launches = GlobalState<uint64>({ key: 'n', initialValue: 0 })

  curves = BoxMap<uint64, CurveData>({ keyPrefix: 'c' })
  /** key: asset id (8 bytes) + holder address (32 bytes) */
  balances = BoxMap<bytes, uint64>({ keyPrefix: 'b' })
  /** Window deposits, same key as balances; same box size, so a claim swaps one box for the other. */
  deposits = BoxMap<bytes, uint64>({ keyPrefix: 'd' })

  @abimethod({ onCreate: 'require' })
  createApplication(platform: Account, burnVault: Application): void {
    assert(platform !== Global.zeroAddress, 'platform required')
    this.platform.value = platform
    this.burnVault.value = burnVault
  }

  // ------------------------------------------------------------ views

  // Public views only wrap module functions: contract code never calls its own ABI methods.

  @readonly
  curveBoxMbr(): uint64 {
    return curveBoxMbr()
  }

  /** MBR of one balance box or one deposit box (they have the same size). */
  @readonly
  holderBoxMbr(): uint64 {
    return holderBoxMbr()
  }

  /** Exact payment `launch` expects. */
  @readonly
  launchCost(creatorDeposit: uint64): uint64 {
    return launchCost(creatorDeposit)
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

  @readonly
  depositOf(asset: Asset, holder: Account): uint64 {
    return this.deposits(this.holderKey(asset, holder)).get({ default: 0 })
  }

  @readonly
  windowOpen(asset: Asset): boolean {
    assert(this.curves(asset.id).exists, 'unknown token')
    return this.isWindowOpen(this.curves(asset.id).value)
  }

  // ------------------------------------------------------------ launch

  /**
   * Creates the token and its curve, and opens the window. The creator may deposit into the
   * window in the same call, with the same per-wallet cap and the same price as everyone else;
   * the creator's window tokens are locked until after graduation.
   * `pay` must be exactly launchCost(creatorDeposit).
   */
  launch(
    pay: gtxn.PaymentTxn,
    name: string,
    unitName: string,
    url: string,
    metadataHash: bytes<32>,
    creatorDeposit: uint64,
  ): uint64 {
    this.checkPayment(pay)
    assert(pay.amount === launchCost(creatorDeposit), 'wrong launch payment')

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
      settled: false,
      realAlgo: 0,
      tokenReserve: SUPPLY,
      creatorFees: 0,
      liquidityFund: 0,
      creatorLocked: 0,
      windowDeposits: 0,
      windowTokens: 0,
      windowRefund: 0,
      windowClaimed: 0,
      windowRefundPaid: 0,
      completed: false,
    }
    this.platformFees.value += LAUNCH_FEE
    this.liabilities.value += LAUNCH_FEE

    if (creatorDeposit > 0) {
      curve = this.depositInternal(created, curve, Txn.sender, creatorDeposit)
    }

    this.curves(created.id).value = clone(curve)
    this.launches.value += 1
    emit<Launched>({ asset: created.id, creator: Txn.sender, creatorDeposit: creatorDeposit, round: Global.round })
    this.checkSolvency()
    return created.id
  }

  // ------------------------------------------------------------ the window

  /**
   * Deposits ALGO into the window. Nothing is bought yet: the deposit becomes a pro-rata share of
   * one buy when the window settles. On a wallet's first deposit, `pay` also covers the deposit box
   * MBR, which comes back on claim. Returns the wallet's total deposit.
   */
  deposit(pay: gtxn.PaymentTxn, asset: Asset): uint64 {
    this.checkPayment(pay)
    let curve = this.loadCurve(asset)
    assert(this.isWindowOpen(curve), 'window closed')

    let amount: uint64 = pay.amount
    if (!this.deposits(this.holderKey(asset, Txn.sender)).exists) {
      assert(amount > holderBoxMbr(), 'payment must cover the deposit box')
      amount = amount - holderBoxMbr()
    }
    curve = this.depositInternal(asset, curve, Txn.sender, amount)

    this.curves(asset.id).value = clone(curve)
    this.checkSolvency()
    return this.deposits(this.holderKey(asset, Txn.sender)).value
  }

  /** Executes all window deposits as one buy on the fresh curve. Anyone may call, once the window is closed. */
  settleWindow(asset: Asset): void {
    let curve = this.loadCurve(asset)
    assert(!curve.settled, 'already settled')
    assert(!this.isWindowOpen(curve), 'window open')
    curve = this.settleInternal(asset, curve)
    this.curves(asset.id).value = clone(curve)
    this.checkSolvency()
  }

  /**
   * Turns `holder`'s deposit into its share of the window: tokens into the internal balance (the
   * creator's are locked instead) and the refund share in ALGO, plus the deposit box MBR when no
   * new box is needed. Anyone may call; everything goes to `holder`. Settles the window if needed.
   * Returns the tokens credited.
   */
  claimWindow(asset: Asset, holder: Account): uint64 {
    let curve = this.loadCurve(asset)
    assert(!this.isWindowOpen(curve), 'window open')
    curve = this.settleInternal(asset, curve)
    const key = this.holderKey(asset, holder)
    assert(this.deposits(key).exists, 'no deposit')
    const tokens = mulDivFloor(curve.windowTokens, this.deposits(key).value, curve.windowDeposits)
    curve = this.claimInternal(asset, curve, holder)
    this.curves(asset.id).value = clone(curve)
    this.checkSolvency()
    return tokens
  }

  // ------------------------------------------------------------ trading (after the window)

  /**
   * Buys on the curve. Settles the window and claims the caller's window share first, if needed.
   * On the first buy of a token the holder pays the balance box MBR, taken from `pay` and
   * returned when the balance goes back to zero.
   */
  buy(pay: gtxn.PaymentTxn, asset: Asset, minTokensOut: uint64): uint64 {
    this.checkPayment(pay)
    let curve = this.prepareTrade(asset)
    const key = this.holderKey(asset, Txn.sender)

    let algoIn: uint64 = pay.amount
    let balance: uint64 = 0
    if (this.balances(key).exists) {
      balance = this.balances(key).value
    } else {
      assert(algoIn > holderBoxMbr(), 'payment must cover the balance box')
      algoIn = algoIn - holderBoxMbr()
    }

    const q = this.quoteBuyInternal(curve, algoIn)
    assert(q.tokensOut >= minTokensOut, 'slippage')

    curve = this.applyBuy(curve, q)
    this.liabilities.value += q.algoSpent
    this.balances(key).value = balance + q.tokensOut
    this.emitTraded(asset, Txn.sender, true, q.algoSpent, q.tokensOut, q.fee, curve)

    if (q.completesCurve) curve = this.markCompleted(asset, curve)
    this.curves(asset.id).value = clone(curve)

    if (q.refund > 0) this.payTo(Txn.sender, q.refund)
    this.checkSolvency()
    return q.tokensOut
  }

  /**
   * Sells back to the curve. Settles the window and claims the caller's window share first, if
   * needed. Selling the whole balance deletes the box and returns its MBR.
   */
  sell(asset: Asset, tokensIn: uint64, minAlgoOut: uint64): uint64 {
    let curve = this.prepareTrade(asset)
    assert(tokensIn > 0, 'zero amount')
    const key = this.holderKey(asset, Txn.sender)
    assert(this.balances(key).exists, 'no balance')
    const balance = this.balances(key).value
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
      this.balances(key).delete()
      payout += holderBoxMbr()
    } else {
      this.balances(key).value = balance - tokensIn
    }

    this.curves(asset.id).value = clone(curve)
    this.emitTraded(asset, Txn.sender, false, algoOut, tokensIn, fee, curve)
    this.payTo(Txn.sender, payout)
    this.checkSolvency()
    return algoOut
  }

  // ------------------------------------------------------------ payouts (fixed destinations only)

  /** Pays the creator's accrued fees in ALGO. Anyone may call; the money only goes to the creator. */
  claimCreatorFees(asset: Asset): uint64 {
    const curve = this.loadCurve(asset)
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

  private loadCurve(asset: Asset): CurveData {
    assert(this.curves(asset.id).exists, 'unknown token')
    return clone(this.curves(asset.id).value)
  }

  private isWindowOpen(curve: CurveData): boolean {
    return Global.round - curve.launchRound < WINDOW_ROUNDS
  }

  /** Common start of buy and sell: window closed and settled, caller's share claimed, curve open. */
  private prepareTrade(asset: Asset): CurveData {
    let curve = this.loadCurve(asset)
    assert(!this.isWindowOpen(curve), 'window open: use deposit')
    curve = this.settleInternal(asset, curve)
    assert(!curve.completed, 'curve complete')
    if (this.deposits(this.holderKey(asset, Txn.sender)).exists) {
      curve = this.claimInternal(asset, curve, Txn.sender)
    }
    return curve
  }

  private depositInternal(asset: Asset, curve: CurveData, depositor: Account, amount: uint64): CurveData {
    assert(amount >= MIN_WINDOW_DEPOSIT, 'deposit below minimum')
    const key = this.holderKey(asset, depositor)
    const total: uint64 = this.deposits(key).get({ default: 0 }) + amount
    assert(total <= WINDOW_WALLET_CAP, 'window wallet cap')
    this.deposits(key).value = total
    curve.windowDeposits += amount
    this.liabilities.value += amount
    emit<Deposited>({
      asset: asset.id,
      depositor: depositor,
      amount: amount,
      walletTotal: total,
      windowTotal: curve.windowDeposits,
    })
    return curve
  }

  /** Settles the window once; a no-op when already settled. The caller checks that the window is closed. */
  private settleInternal(asset: Asset, curve: CurveData): CurveData {
    if (curve.settled) return curve
    curve.settled = true
    if (curve.windowDeposits === 0) {
      emit<WindowSettled>({
        asset: asset.id,
        deposits: 0,
        algoSpent: 0,
        tokens: 0,
        refund: 0,
        feeCreator: 0,
        feePlatform: 0,
        feeLiquidity: 0,
        realAlgo: curve.realAlgo,
        tokenReserve: curve.tokenReserve,
      })
      return curve
    }
    // The deposits are already counted in liabilities: what is spent moves into the curve and the
    // fees, the refund stays owed to the depositors until they claim.
    const q = this.quoteBuyInternal(curve, curve.windowDeposits)
    curve = this.applyBuy(curve, q)
    curve.windowTokens = q.tokensOut
    curve.windowRefund = q.refund
    const split = this.splitFee(q.fee)
    emit<WindowSettled>({
      asset: asset.id,
      deposits: curve.windowDeposits,
      algoSpent: q.algoSpent,
      tokens: q.tokensOut,
      refund: q.refund,
      feeCreator: split.creator,
      feePlatform: split.platform,
      feeLiquidity: split.liquidity,
      realAlgo: curve.realAlgo,
      tokenReserve: curve.tokenReserve,
    })
    if (q.completesCurve) curve = this.markCompleted(asset, curve)
    return curve
  }

  /** Pays out one depositor's share. The window must be settled and the deposit box must exist. */
  private claimInternal(asset: Asset, curve: CurveData, holder: Account): CurveData {
    const key = this.holderKey(asset, holder)
    const deposit = this.deposits(key).value
    const tokens = mulDivFloor(curve.windowTokens, deposit, curve.windowDeposits)
    const refund = mulDivFloor(curve.windowRefund, deposit, curve.windowDeposits)
    this.deposits(key).delete()

    let payout: uint64 = refund
    const locked = holder === curve.creator
    if (locked) {
      curve.creatorLocked += tokens
      payout += holderBoxMbr()
    } else if (this.balances(key).exists) {
      this.balances(key).value = this.balances(key).value + tokens
      payout += holderBoxMbr()
    } else if (tokens > 0) {
      // the freed deposit box MBR pays for the new balance box
      this.balances(key).value = tokens
    } else {
      payout += holderBoxMbr()
    }

    curve.windowClaimed += deposit
    curve.windowRefundPaid += refund
    this.liabilities.value = this.liabilities.value - refund
    if (curve.windowClaimed === curve.windowDeposits) {
      // last claim: the refund rounding dust joins the coin's liquidity fund (still a liability)
      curve.liquidityFund += curve.windowRefund - curve.windowRefundPaid
    }
    emit<WindowClaimed>({ asset: asset.id, holder: holder, deposit: deposit, tokens: tokens, refund: refund, locked: locked })
    if (payout > 0) this.payTo(holder, payout)
    return curve
  }

  private markCompleted(asset: Asset, curve: CurveData): CurveData {
    curve.completed = true
    emit<CurveCompleted>({
      asset: asset.id,
      realAlgo: curve.realAlgo,
      tokenReserve: curve.tokenReserve,
      liquidityFund: curve.liquidityFund,
    })
    return curve
  }

  private splitFee(fee: uint64): { creator: uint64; platform: uint64; liquidity: uint64 } {
    const creator: uint64 = (fee * CREATOR_SHARE_BPS) / BPS
    const platform: uint64 = (fee * PLATFORM_SHARE_BPS) / BPS
    return { creator: creator, platform: platform, liquidity: fee - creator - platform }
  }

  private quoteBuyInternal(curve: CurveData, algoIn: uint64): BuyQuote {
    assert(algoIn > 0, 'zero amount')
    assert(curve.tokenReserve > GRADUATION_RESERVE, 'curve complete')
    const x: uint64 = VIRTUAL_ALGO + curve.realAlgo
    const k: biguint = BigUint(x) * BigUint(curve.tokenReserve)

    let gross: uint64 = algoIn
    let fee = bpsCeil(gross, FEE_BPS)
    assert(fee < gross, 'amount too small to cover fees')
    let net: uint64 = gross - fee

    let newY = toU64(ceilDivBig(k, BigUint(x + net)))
    let completes = false
    if (newY <= GRADUATION_RESERVE) {
      // Overshoot: sell exactly what is left and refund the rest (grossForNet in packages/curve).
      completes = true
      newY = GRADUATION_RESERVE
      const netNeeded: uint64 = toU64(ceilDivBig(k, BigUint(GRADUATION_RESERVE))) - x
      gross = toU64(ceilDivBig(BigUint(netNeeded) * BigUint(BPS), BigUint(BPS - FEE_BPS)))
      while (gross - bpsCeil(gross, FEE_BPS) < netNeeded) {
        gross += 1
      }
      assert(gross <= algoIn, 'internal: gross above input')
      fee = bpsCeil(gross, FEE_BPS)
      net = gross - fee
    }

    const tokensOut: uint64 = curve.tokenReserve - newY
    assert(tokensOut > 0, 'amount too small')
    return {
      tokensOut: tokensOut,
      algoSpent: gross,
      refund: algoIn - gross,
      netAlgo: net,
      fee: fee,
      newReserve: newY,
      completesCurve: completes,
    }
  }

  /** Moves a quoted buy into the curve and the fee buckets. Liabilities are the caller's job. */
  private applyBuy(curve: CurveData, q: BuyQuote): CurveData {
    const split = this.splitFee(q.fee)
    curve.realAlgo += q.netAlgo
    curve.tokenReserve = q.newReserve
    curve.creatorFees += split.creator
    curve.liquidityFund += split.liquidity
    this.platformFees.value += split.platform
    return curve
  }

  private emitTraded(asset: Asset, trader: Account, isBuy: boolean, algo: uint64, tokens: uint64, fee: uint64, curve: CurveData): void {
    const split = this.splitFee(fee)
    emit<Traded>({
      asset: asset.id,
      trader: trader,
      isBuy: isBuy,
      algo: algo,
      tokens: tokens,
      feeCreator: split.creator,
      feePlatform: split.platform,
      feeLiquidity: split.liquidity,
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
