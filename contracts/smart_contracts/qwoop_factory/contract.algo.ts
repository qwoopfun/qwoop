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
  OpUpFeeSource,
  TransactionType,
  Txn,
  abimethod,
  assert,
  clone,
  emit,
  ensureBudget,
  gtxn,
  itxn,
  op,
  readonly,
} from '@algorandfoundation/algorand-typescript'
import type { biguint, bytes, uint64 } from '@algorandfoundation/algorand-typescript'
import { methodSelector, sizeOf } from '@algorandfoundation/algorand-typescript/arc4'
import { tinymanPoolAddress } from '../lib/tinyman.algo'

/**
 * QwoopFactory, curve phase.
 *
 * One immutable application for every token (docs/RULES.md):
 *  - `launch` creates the ASA with every role empty and the whole supply held here;
 *  - the creator's first buy (optional) executes inside `launch`, on the fresh curve, before the
 *    window: from the start price, with the normal fee, at most 2% of the supply (the window wallet
 *    cap), and its tokens stay locked until graduation;
 *  - the first WINDOW_ROUNDS rounds are the Qwoop Window (§4): buys are deposits, and all
 *    deposits execute as one buy on the curve as the launch left it, so everyone in the window pays
 *    the same price (the creator does not deposit: the creator bought at launch);
 *  - after the window, `buy` / `sell` trade on a constant-product curve with a virtual ALGO reserve;
 *  - balances live in boxes until graduation (no opt-in on the curve);
 *  - fees accrue here and are paid out only to fixed destinations (creator, platform).
 *
 * The math mirrors packages/curve exactly; tests compare both on random inputs.
 * No update, no delete, no admin.
 *
 * Graduation (docs/RULES.md §6): once the curve is complete, anyone sends one group that bootstraps the token's Tinyman v2 pool (if nobody did yet)
 * and calls `graduate`. The factory computes the pool address itself, adds the initial liquidity at
 * the curve's final price, keeps the LP tokens forever (no code path can send them) and sends the
 * rest of the curve's tokens to the BurnVault. Only then can holders claim their tokens as the ASA.
 * Before graduation no token ever leaves this app, so nobody can seed the pool at a wrong price.
 *
 * Every token is addressed by its launch id (0, 1, 2, ... in launch order), not by its ASA id: box
 * names must be listed when the transaction is sent, and a new ASA's id is only known once the
 * transaction is in a block.
 *
 * The platform account is QwoopBuyback (fixed at deploy): sweepPlatformFees pays it, and it buys
 * and burns $QWOOP. sweepSurplus pays the surplus (block rewards, stray ALGO) to QwoopRewards.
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
/**
 * Largest total deposit per wallet in the window, and largest creator first buy at launch: the cost
 * of 2% of supply on the fresh curve (windowWalletCap).
 */
const WINDOW_WALLET_CAP: uint64 = 329_828_901
/** Smallest single deposit, and smallest creator first buy (0.1 ALGO), against dust and box spam. */
const MIN_WINDOW_DEPOSIT: uint64 = 100_000

/** Anti-spam launch fee, to the platform. */
const LAUNCH_FEE: uint64 = 10_000_000 // 10 ALGO

// Box MBR: 2,500 + 400 x (key + value) microAlgo
const BOX_FLAT_MBR: uint64 = 2_500
const BOX_BYTE_MBR: uint64 = 400

/**
 * Opcode budget each heavy step needs, measured on LocalNet (integration tests print the table).
 * An app call gets 700; `ensureBudget` tops it up with inner op-up calls paid from the caller's fee
 * (OpUpFeeSource.GroupCredit, never from this app's ALGO), only when the step would run short.
 */
const SETTLE_BUDGET: uint64 = 700
const CLAIM_BUDGET: uint64 = 400
const QUOTE_BUDGET: uint64 = 600
const OVERSHOOT_BUDGET: uint64 = 700
const SELL_BUDGET: uint64 = 600
const GRADUATE_BUDGET: uint64 = 1_400
const HARVEST_BUDGET: uint64 = 1_400
/** Of the LP growth a harvest finds, this share stays in the pool for good (it deepens the pool). */
const HARVEST_KEEP_BPS: uint64 = 1_000
/**
 * The creator's share of the ALGO a harvest brings out; the rest goes to the platform fees.
 * 50/50, not the curve's 2:1: the LP earns 0.25% a swap where pump.fun, Pons and Zora charge ~1%,
 * so the platform needs a bigger slice of the smaller fee (the platform rules).
 */
const HARVEST_CREATOR_BPS: uint64 = 5_000
/** LP that Tinyman v2 keeps in the pool forever at the first deposit (issued = ours + this). */
const TINYMAN_LOCKED_LP: uint64 = 1_000

/** Paid to whoever graduates a token, from its liquidity fund: covers the pool bootstrap (~0.95 ALGO) and the fees. */
const GRADUATION_REWARD: uint64 = 2_000_000

/**
 * The way out if graduation never comes (Tinyman retires its validator, or the pool cannot be made):
 * this long after a curve completes without graduating, sells on the curve open again, at the curve's
 * price and fee, and the creator may sell the locked tokens too. Buys stay closed, and the
 * graduation stays possible. 30 days, by block timestamp (round times change; time does not).
 */
const EXIT_DELAY_SECONDS: uint64 = 2_592_000

// ---------------------------------------------------------------- types

export type CurveData = {
  /** The token (ASA) this curve sells. */
  asset: uint64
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
  /** Creator's locked tokens (the first buy at launch), released after graduation. */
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
  /** Block timestamp when the curve completed (0 before); sells reopen EXIT_DELAY_SECONDS after it if it never graduates. */
  completedAt: uint64
  /** The Tinyman v2 LP token of the pool made at graduation (0 before). */
  lpAsset: uint64
  /** LP tokens locked here: the LP from graduation, adjusted by each harvest. */
  lpLocked: uint64
  /** Value of the locked LP when it was last set (graduation or harvest): sqrt(r1 * r2), rounded up... */
  rootK0: uint64
  /** ...and the pool's issued LP at that moment. Locked value = lpLocked * rootK0 / issued0, and it never goes down. */
  issued0: uint64
  /** Liquidity is in the pool: holders may claim the ASA. */
  graduated: boolean
}

// ARC-28 events, read by the indexer
type Launched = { launchId: uint64; asset: uint64; creator: Account; creatorBuy: uint64; round: uint64 }
/** The creator's first buy, inside the launch call, before the window (no Traded or Deposited for it). */
type CreatorBought = {
  asset: uint64
  creator: Account
  algo: uint64
  tokens: uint64
  feeCreator: uint64
  feePlatform: uint64
  feeLiquidity: uint64
  realAlgo: uint64
  tokenReserve: uint64
}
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
type Graduated = {
  asset: uint64
  pool: Account
  lpAsset: uint64
  lpLocked: uint64
  poolAlgo: uint64
  poolTokens: uint64
  lockedTokens: uint64
  reward: uint64
}
type Harvested = { asset: uint64; lpRemoved: uint64; algo: uint64; creator: uint64; platform: uint64; burned: uint64 }
type TokensClaimed = { asset: uint64; holder: Account; amount: uint64 }
type CreatorClaimed = { asset: uint64; creator: Account; amount: uint64 }
type PlatformSwept = { platform: Account; amount: uint64 }
type SurplusSwept = { amount: uint64; to: Account }
type NodeOnline = { operator: Account; voteFirst: uint64; voteLast: uint64; fee: uint64 }
type NodeOffline = { operator: Account }
type NodeOperatorSet = { operator: Account }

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

/** MBR of one balance box or one deposit box (same size: prefix + launch id + address, uint64 value). */
function holderBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + 32 + 8)
}

/** The creator's first buy needs no box: its tokens are counted in the curve box (creatorLocked). */
function launchCost(creatorBuy: uint64): uint64 {
  return LAUNCH_FEE + Global.assetCreateMinBalance + curveBoxMbr() + creatorBuy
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

/** Decimal digits of v, for notes people read. */
function itoa(v: uint64): bytes {
  if (v === 0) return Bytes('0')
  let out = Bytes('')
  let n = v
  while (n > 0) {
    out = op.extract(Bytes('0123456789'), n % 10, 1).concat(out)
    n = n / 10
  }
  return out
}

function minU64(a: uint64, b: uint64): uint64 {
  return a < b ? a : b
}


// ---------------------------------------------------------------- contract

export class QwoopFactory extends Contract {
  /** Platform treasury (a Falcon account). Fixed at deploy, never changeable. */
  platform = GlobalState<Account>({ key: 'p' })
  /** BurnVault application. Fixed at deploy. */
  burnVault = GlobalState<Application>({ key: 'v' })
  /** Tinyman v2 validator app (mainnet 1002541853, testnet 148607000). Fixed at deploy. */
  tinyman = GlobalState<Application>({ key: 't' })
  /** NFD registry app (mainnet 760937186, testnet 84366825; 0 where there is none). Fixed at deploy. */
  nfdRegistry = GlobalState<Application>({ key: 'r' })
  /** Accrued platform fees in microAlgo. */
  platformFees = GlobalState<uint64>({ key: 'pf', initialValue: 0 })
  /** Everything this app owes (curves, fees, funds, unsettled deposits), in microAlgo. Checked after every call. */
  liabilities = GlobalState<uint64>({ key: 'l', initialValue: 0 })
  launches = GlobalState<uint64>({ key: 'n', initialValue: 0 })
  /**
   * Can register this app's account online for consensus (keyreg), hand the role on, and nothing
   * else: no method lets it move funds or change any rule. The zero address turns it off.
   */
  nodeOperator = GlobalState<Account>({ key: 'o' })
  /**
   * QwoopRewards (the traders' cashback): sweepSurplus pays the surplus there. Fixed at deploy; the
   * zero address keeps the surplus as platform fees (the buyback).
   */
  rewards = GlobalState<Account>({ key: 'rw' })

  /** key: launch id (0, 1, 2, ...) */
  curves = BoxMap<uint64, CurveData>({ keyPrefix: 'c' })
  /** key: launch id (8 bytes) + holder address (32 bytes) */
  balances = BoxMap<bytes, uint64>({ keyPrefix: 'b' })
  /** Window deposits, same key as balances; same box size, so a claim swaps one box for the other. */
  deposits = BoxMap<bytes, uint64>({ keyPrefix: 'd' })

  @abimethod({ onCreate: 'require' })
  createApplication(
    platform: Account,
    burnVault: Application,
    tinyman: Application,
    nfdRegistry: Application,
    nodeOperator: Account,
    rewards: Account,
  ): void {
    assert(platform !== Global.zeroAddress, 'platform required')
    assert(burnVault.id !== 0 && tinyman.id !== 0, 'apps required')
    this.platform.value = platform
    this.burnVault.value = burnVault
    this.tinyman.value = tinyman
    this.nfdRegistry.value = nfdRegistry
    this.nodeOperator.value = nodeOperator
    this.rewards.value = rewards
  }

  // ------------------------------------------------------------ views

  // Public views only wrap module functions: contract code never calls its own ABI methods.

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-factory/1.1'
  }

  @readonly
  curveBoxMbr(): uint64 {
    return curveBoxMbr()
  }

  /** MBR of one balance box or one deposit box (they have the same size). */
  @readonly
  holderBoxMbr(): uint64 {
    return holderBoxMbr()
  }

  /** Exact payment `launch` expects for a first buy of `creatorBuy` microAlgo (0: none). */
  @readonly
  launchCost(creatorBuy: uint64): uint64 {
    return launchCost(creatorBuy)
  }

  @readonly
  getCurve(launchId: uint64): CurveData {
    return this.loadCurve(launchId)
  }

  @readonly
  balanceOf(launchId: uint64, holder: Account): uint64 {
    return this.balances(this.holderKey(launchId, holder)).get({ default: 0 })
  }

  @readonly
  depositOf(launchId: uint64, holder: Account): uint64 {
    return this.deposits(this.holderKey(launchId, holder)).get({ default: 0 })
  }

  @readonly
  windowOpen(launchId: uint64): boolean {
    return this.isWindowOpen(this.loadCurve(launchId))
  }

  /** The token's Tinyman v2 pool address (the group that graduates it bootstraps this account). */
  @readonly
  poolAddress(launchId: uint64): Account {
    return tinymanPoolAddress(this.tinyman.value.id, this.loadCurve(launchId).asset)
  }

  /**
   * When sells reopen on a curve that completed and never graduated (a block timestamp); 0 when the
   * curve is not complete, or it graduated.
   */
  @readonly
  exitOpensAt(launchId: uint64): uint64 {
    const curve = this.loadCurve(launchId)
    return curve.completed && !curve.graduated ? curve.completedAt + EXIT_DELAY_SECONDS : 0
  }

  /** Exact payment `graduate` expects: the LP opt-in, plus the BurnVault's opt-in when it is not opted in yet. */
  @readonly
  graduationCost(launchId: uint64): uint64 {
    return this.graduationMbr(Asset(this.loadCurve(launchId).asset))
  }

  // ------------------------------------------------------------ launch

  /**
   * Creates the token and its curve, and opens the window. `creatorBuy` is the creator's first buy
   * in microAlgo, gross (0: none): it executes here, on the fresh curve, before the window opens,
   * from the start price and with the normal fee. It is capped like a window wallet
   * (MIN_WINDOW_DEPOSIT..WINDOW_WALLET_CAP, so at most 2% of the supply), and its tokens are locked
   * in the curve until graduation (claimTokens); if the curve completes but never graduates, the
   * 30-day exit lets the creator sell them; if the curve never completes, they stay locked for good.
   * The creator cannot deposit in the window. The window then settles on the curve this buy left.
   * `pay` must be exactly launchCost(creatorBuy). With a first buy, the quote may need inner op-up
   * calls, paid from the group's fee credit (OpUpFeeSource.GroupCredit), like a buy.
   * The token's launch id is `launches` before this call (also in the Launched event); every other
   * method takes it. Returns the ASA id.
   */
  launch(
    pay: gtxn.PaymentTxn,
    name: string,
    unitName: string,
    url: string,
    metadataHash: bytes<32>,
    creatorBuy: uint64,
  ): uint64 {
    this.checkPayment(pay)
    // the creator's first buy is capped like a window wallet (0: no buy)
    assert(creatorBuy === 0 || creatorBuy >= MIN_WINDOW_DEPOSIT, 'buy below minimum')
    assert(creatorBuy <= WINDOW_WALLET_CAP, 'creator buy cap')
    assert(pay.amount === launchCost(creatorBuy), 'wrong launch payment')
    // Boxes are keyed by the launch number, which the caller knows before sending (the ASA id is
    // only known once the transaction is in a block, too late for the box references).
    const id: uint64 = this.launches.value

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
      asset: created.id,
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
      completedAt: 0,
      lpAsset: 0,
      lpLocked: 0,
      rootK0: 0,
      issued0: 0,
      graduated: false,
    }
    this.platformFees.value += LAUNCH_FEE
    this.liabilities.value += LAUNCH_FEE
    emit<Launched>({ launchId: id, asset: created.id, creator: Txn.sender, creatorBuy: creatorBuy, round: Global.round })

    if (creatorBuy > 0) {
      // the creator's first buy: on the fresh curve, before the window, from the start price
      const q = this.quoteBuyInternal(curve, creatorBuy)
      // 2% of the supply never reaches the end of the curve, so nothing is refunded
      assert(!q.completesCurve, 'creator buy completes the curve')
      curve = this.applyBuy(curve, q)
      this.liabilities.value += q.algoSpent
      curve.creatorLocked = q.tokensOut
      const split = this.splitFee(q.fee)
      emit<CreatorBought>({
        asset: created.id,
        creator: Txn.sender,
        algo: q.algoSpent,
        tokens: q.tokensOut,
        feeCreator: split.creator,
        feePlatform: split.platform,
        feeLiquidity: split.liquidity,
        realAlgo: curve.realAlgo,
        tokenReserve: curve.tokenReserve,
      })
    }

    this.curves(id).value = clone(curve)
    this.launches.value = id + 1
    this.checkSolvency()
    return created.id
  }

  // ------------------------------------------------------------ the window

  /**
   * Deposits ALGO into the window. Nothing is bought yet: the deposit becomes a pro-rata share of
   * one buy when the window settles. On a wallet's first deposit, `pay` also covers the deposit box
   * MBR, which comes back on claim. The creator cannot deposit (the creator's first buy happens in
   * `launch`). Returns the wallet's total deposit.
   */
  deposit(pay: gtxn.PaymentTxn, launchId: uint64): uint64 {
    this.checkPayment(pay)
    let curve = this.loadCurve(launchId)
    assert(this.isWindowOpen(curve), 'window closed')
    assert(Txn.sender !== curve.creator, 'the creator buys at launch')

    let amount: uint64 = pay.amount
    if (!this.deposits(this.holderKey(launchId, Txn.sender)).exists) {
      assert(amount > holderBoxMbr(), 'payment must cover the deposit box')
      amount = amount - holderBoxMbr()
    }
    curve = this.depositInternal(launchId, curve, Txn.sender, amount)

    this.curves(launchId).value = clone(curve)
    this.checkSolvency()
    return this.deposits(this.holderKey(launchId, Txn.sender)).value
  }

  /**
   * Executes all window deposits as one buy on the curve as the launch left it (after the creator's
   * first buy, if any). Anyone may call, once the window is closed.
   */
  settleWindow(launchId: uint64): void {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    let curve = this.loadCurve(launchId)
    assert(!curve.settled, 'already settled')
    assert(!this.isWindowOpen(curve), 'window open')
    curve = this.settleInternal(launchId, curve)
    this.curves(launchId).value = clone(curve)
    this.checkExit(shortBefore)
  }

  /**
   * Turns `holder`'s deposit into its share of the window: tokens into the internal balance (a
   * creator's deposit, which only an older version took, is locked instead) and the refund share in
   * ALGO, plus the deposit box MBR when no new box is needed. Anyone may call; everything goes to
   * `holder`. Settles the window if needed. Returns the tokens credited.
   */
  claimWindow(launchId: uint64, holder: Account): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    let curve = this.loadCurve(launchId)
    assert(!this.isWindowOpen(curve), 'window open')
    curve = this.settleInternal(launchId, curve)
    const key = this.holderKey(launchId, holder)
    assert(this.deposits(key).exists, 'no deposit')
    const tokens = mulDivFloor(curve.windowTokens, this.deposits(key).value, curve.windowDeposits)
    curve = this.claimInternal(launchId, curve, holder)
    this.curves(launchId).value = clone(curve)
    this.checkExit(shortBefore)
    return tokens
  }

  // ------------------------------------------------------------ trading (after the window)

  /**
   * Buys on the curve. Settles the window and claims the caller's window share first, if needed.
   * On the first buy of a token the holder pays the balance box MBR, taken from `pay` and
   * returned when the balance goes back to zero.
   */
  buy(pay: gtxn.PaymentTxn, launchId: uint64, minTokensOut: uint64): uint64 {
    this.checkPayment(pay)
    let curve = this.prepareTrade(launchId, false)
    const key = this.holderKey(launchId, Txn.sender)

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
    this.emitTraded(Txn.sender, true, q.algoSpent, q.tokensOut, q.fee, curve)

    if (q.completesCurve) curve = this.markCompleted(curve)
    this.curves(launchId).value = clone(curve)

    if (q.refund > 0) this.payTo(Txn.sender, q.refund)
    this.checkSolvency()
    return q.tokensOut
  }

  /**
   * Sells back to the curve. Settles the window and claims the caller's window share first, if
   * needed. Selling the whole balance deletes the box and returns its MBR.
   * On a complete curve this only works once the exit is open (EXIT_DELAY_SECONDS after completion,
   * never graduated); then the creator's locked tokens can be sold too, before the balance.
   */
  sell(launchId: uint64, tokensIn: uint64, minAlgoOut: uint64): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    let curve = this.prepareTrade(launchId, true)
    assert(tokensIn > 0, 'zero amount')
    const key = this.holderKey(launchId, Txn.sender)
    const hasBox = this.balances(key).exists
    const balance: uint64 = hasBox ? this.balances(key).value : 0
    // graduation never came: the creator's locked tokens may leave the same way
    const locked: uint64 = Txn.sender === curve.creator && this.isExitOpen(curve) ? curve.creatorLocked : 0
    assert(hasBox || locked > 0, 'no balance')
    assert(tokensIn <= balance + locked, 'insufficient balance')
    const fromLocked = minU64(tokensIn, locked)
    const fromBalance: uint64 = tokensIn - fromLocked

    const newY: uint64 = curve.tokenReserve + tokensIn
    assert(newY <= SUPPLY, 'sell exceeds circulating')
    ensureBudget(SELL_BUDGET, OpUpFeeSource.GroupCredit)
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

    curve.creatorLocked = curve.creatorLocked - fromLocked
    let payout: uint64 = algoOut
    if (hasBox && fromBalance === balance) {
      this.balances(key).delete()
      payout += holderBoxMbr()
    } else if (fromBalance > 0) {
      this.balances(key).value = balance - fromBalance
    }

    this.curves(launchId).value = clone(curve)
    this.emitTraded(Txn.sender, false, algoOut, tokensIn, fee, curve)
    this.payTo(Txn.sender, payout)
    this.checkExit(shortBefore)
    return algoOut
  }

  // ------------------------------------------------------------ graduation

  /**
   * Moves a complete curve into its Tinyman v2 pool. Anyone may call, in a group that has already
   * bootstrapped the pool (a payment to the pool and its logicsig's OptIn to Tinyman with
   * "bootstrap"), unless someone bootstrapped it before. `pay` is exactly graduationCost(launchId).
   *
   * The pool gets all the real ALGO plus the usable part of the liquidity fund, and tokens at the
   * curve's final price (packages/curve graduationSplit, with the fund net of the reward). The rest
   * of the curve's tokens go to the BurnVault; the LP tokens stay here, and no code path sends them.
   * The caller gets GRADUATION_REWARD (at most the fund). Returns the LP tokens locked.
   */
  graduate(pay: gtxn.PaymentTxn, launchId: uint64, pool: Account): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    this.checkPayment(pay)
    // measured as before the payment arrived: the payment covers the opt-ins, the rest is refunded
    const shortBefore = this.shortfallLess(pay.amount)
    ensureBudget(GRADUATE_BUDGET, OpUpFeeSource.GroupCredit)
    let curve = this.loadCurve(launchId)
    const asset = Asset(curve.asset)
    assert(curve.completed, 'curve not complete')
    assert(!curve.graduated, 'already graduated')
    // at least the opt-ins; more is refunded (someone may have opted the BurnVault in meanwhile)
    assert(pay.amount >= this.graduationMbr(asset), 'wrong graduation payment')

    // The pool is the one Tinyman would accept for this pair, never an address the caller chose.
    const tm = this.tinyman.value
    assert(pool === tinymanPoolAddress(tm.id, asset.id), 'not the pool of this token')
    assert(pool.isOptedIn(tm), 'pool not bootstrapped')
    const [asset1, has1] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_1_id'))
    const [asset2, has2] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_2_id'))
    assert(has1 && has2 && asset1 === asset.id && asset2 === 0, 'pool pair mismatch')
    const [issued, hasIssued] = op.AppLocal.getExUint64(pool, tm, Bytes('issued_pool_tokens'))
    assert(hasIssued && issued === 0, 'pool already has liquidity')
    const [lpId, hasLp] = op.AppLocal.getExUint64(pool, tm, Bytes('pool_token_asset_id'))
    assert(hasLp && lpId !== 0, 'pool has no LP token')
    const lp = Asset(lpId)

    // The split. The reward comes out of the liquidity fund first.
    const reward = minU64(GRADUATION_REWARD, curve.liquidityFund)
    const fund: uint64 = curve.liquidityFund - reward
    const usableFund = minU64(fund, VIRTUAL_ALGO)
    const poolAlgo: uint64 = curve.realAlgo + usableFund
    const poolTokens = mulDivFloor(poolAlgo, curve.tokenReserve, VIRTUAL_ALGO + curve.realAlgo)
    const lockedTokens: uint64 = curve.tokenReserve - poolTokens
    assert(poolAlgo > 0 && poolTokens > 0, 'nothing to pool')

    const self = Global.currentApplicationAddress
    const vault = this.burnVault.value.address
    const vaultNeedsOptIn = !vault.isOptedIn(asset)

    // LP opt-in, then the initial liquidity as one inner group (Tinyman reads Gtxn[N-2] and Gtxn[N-1]).
    itxn.assetTransfer({ xferAsset: lp, assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
    itxn.submitGroup(
      itxn.assetTransfer({ xferAsset: asset, assetReceiver: pool, assetAmount: poolTokens, fee: 0 }),
      itxn.payment({ receiver: pool, amount: poolAlgo, fee: 0 }),
      itxn.applicationCall({
        appId: tm,
        appArgs: [Bytes('add_initial_liquidity')],
        accounts: [pool],
        assets: [lp],
        fee: 0,
      }),
    )
    // What Tinyman actually sent, not our own formula.
    const lpLocked = lp.balance(self)
    assert(lpLocked > 0, 'no LP received')
    // The value locked today, the floor every harvest keeps. Tinyman set the reserves to exactly
    // what we sent and issued our LP plus the 1000 it keeps (the pool had none before: checked above).
    const rootK0 = ceilSqrt(BigUint(poolTokens) * BigUint(poolAlgo))
    const issued0: uint64 = lpLocked + TINYMAN_LOCKED_LP

    // The rest of the curve's tokens: locked forever in the BurnVault.
    if (lockedTokens > 0) this.burnTokens(asset, lockedTokens, vaultNeedsOptIn)

    // The money: pool ALGO and the reward leave; a fund too large to pair goes to the platform.
    this.liabilities.value = this.liabilities.value - poolAlgo - reward
    this.platformFees.value += fund - usableFund
    curve.realAlgo = 0
    curve.tokenReserve = 0
    curve.liquidityFund = 0
    curve.lpAsset = lpId
    curve.lpLocked = lpLocked
    curve.rootK0 = rootK0
    curve.issued0 = issued0
    curve.graduated = true
    this.curves(launchId).value = clone(curve)

    if (reward > 0) this.payTo(Txn.sender, reward)
    // what the opt-ins really used: the LP opt-in, and the BurnVault's only if it was made now
    let used: uint64 = Global.assetOptInMinBalance
    if (vaultNeedsOptIn && lockedTokens > 0) used += Global.assetOptInMinBalance
    if (pay.amount > used) this.payTo(Txn.sender, pay.amount - used)
    emit<Graduated>({
      asset: curve.asset,
      pool: pool,
      lpAsset: lpId,
      lpLocked: lpLocked,
      poolAlgo: poolAlgo,
      poolTokens: poolTokens,
      lockedTokens: lockedTokens,
      reward: reward,
    })
    this.checkExit(shortBefore)
    return lpLocked
  }

  /**
   * After graduation: sends `holder` their tokens as the ASA (the internal balance, an unclaimed
   * window share, and for the creator the locked tokens of the first buy) and returns the box MBR.
   * Anyone may call; everything goes to `holder`, who must be opted in to the ASA. Returns the
   * tokens sent.
   */
  claimTokens(launchId: uint64, holder: Account): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    let curve = this.loadCurve(launchId)
    const asset = Asset(curve.asset)
    assert(curve.graduated, 'not graduated')
    assert(holder.isOptedIn(asset), 'holder not opted in')
    const key = this.holderKey(launchId, holder)
    if (this.deposits(key).exists) curve = this.claimInternal(launchId, curve, holder)

    let amount: uint64 = 0
    let mbr: uint64 = 0
    if (this.balances(key).exists) {
      amount = this.balances(key).value
      this.balances(key).delete()
      mbr = holderBoxMbr()
    }
    if (holder === curve.creator && curve.creatorLocked > 0) {
      amount += curve.creatorLocked
      curve.creatorLocked = 0
    }
    assert(amount > 0, 'nothing to claim')
    this.curves(launchId).value = clone(curve)

    itxn.assetTransfer({ xferAsset: asset, assetReceiver: holder, assetAmount: amount, fee: 0 }).submit()
    if (mbr > 0) this.payTo(holder, mbr)
    emit<TokensClaimed>({ asset: curve.asset, holder: holder, amount: amount })
    this.checkExit(shortBefore)
    return amount
  }

  /**
   * After graduation: takes the trading fees the locked LP earned on Tinyman, never the liquidity.
   * Tinyman leaves 0.25% of every swap in the pool, so one LP token's value, sqrt(r1 * r2) / issued,
   * only grows. This keeps enough LP to hold the locked value (lpLocked * rootK0 / issued0) and
   * removes the rest, less HARVEST_KEEP_BPS of it, which stays in the pool and joins the locked
   * value. Of what comes out, the ALGO is split half to the creator and half to the
   * platform (so to the $QWOOP buyback), and the tokens go to the BurnVault.
   * Swaps cannot lower k, donations do not enter the reserves, Tinyman locks the pool during a
   * flash loan, and a price pushed away before a harvest makes the reserves worth more, not less.
   * A price pushed away does change the mix (more tokens burned, less ALGO), so a harvest must be a
   * top-level call in a group with no other app call (assertNoSwapAround): nobody can wrap it in a
   * swap and the swap back. Anyone may call. Returns the LP removed.
   */
  harvest(launchId: uint64): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    // no swap can sit around a harvest in the same group, so a price pushed away for the harvest is
    // a bet across blocks, not a free round trip
    this.assertNoSwapAround()
    ensureBudget(HARVEST_BUDGET, OpUpFeeSource.GroupCredit)
    const curve = this.loadCurve(launchId)
    assert(curve.graduated, 'not graduated')
    const asset = Asset(curve.asset)
    const lp = Asset(curve.lpAsset)
    const tm = this.tinyman.value
    const pool = tinymanPoolAddress(tm.id, asset.id)
    const self = Global.currentApplicationAddress

    // LP to keep: ceil(lpLocked * rootK0 * issued / (issued0 * rootK)), so the locked value never drops.
    const [rootK, issued] = this.poolValueFloor(pool)
    const keepBig = ceilDivBig(
      BigUint(curve.lpLocked) * BigUint(curve.rootK0) * BigUint(issued),
      BigUint(curve.issued0) * BigUint(rootK),
    )
    const held = lp.balance(self)
    assert(BigUint(held) > keepBig, 'nothing to harvest')
    const excess: uint64 = held - toU64(keepBig)
    const take: uint64 = excess - bpsCeil(excess, HARVEST_KEEP_BPS)
    assert(take > 0, 'nothing to harvest')

    const algoBefore = self.balance
    const tokensBefore = asset.balance(self)
    itxn.submitGroup(
      itxn.assetTransfer({ xferAsset: lp, assetReceiver: pool, assetAmount: take, fee: 0 }),
      itxn.applicationCall({
        appId: tm,
        appArgs: [Bytes('remove_liquidity'), op.itob(0), op.itob(0)],
        accounts: [pool],
        // both assets: with only one, Tinyman v2 does a single-asset withdrawal (it swaps the other half)
        assets: [asset, Asset(0)],
        fee: 0,
      }),
    )
    const algoOut: uint64 = self.balance - algoBefore
    const tokensOut: uint64 = asset.balance(self) - tokensBefore

    // The new locked value: everything still held, measured now (the kept share joins it).
    const [newRootK, newIssued] = this.poolValue(pool)
    curve.lpLocked = held - take
    curve.rootK0 = newRootK
    curve.issued0 = newIssued

    // The tokens are burned; a BurnVault opt-in, if one is still needed, is paid from the harvest.
    const vaultNeedsOptIn = tokensOut > 0 && !this.burnVault.value.address.isOptedIn(asset)
    const optInCost: uint64 = vaultNeedsOptIn ? Global.assetOptInMinBalance : 0
    assert(algoOut > optInCost, 'harvest too small')
    const algoNet: uint64 = algoOut - optInCost
    const creatorPart = mulDivFloor(algoNet, HARVEST_CREATOR_BPS, BPS)
    const platformPart: uint64 = algoNet - creatorPart
    curve.creatorFees += creatorPart
    this.curves(launchId).value = clone(curve)
    this.platformFees.value += platformPart
    this.liabilities.value += algoNet

    if (tokensOut > 0) this.burnTokens(asset, tokensOut, vaultNeedsOptIn)
    emit<Harvested>({ asset: curve.asset, lpRemoved: take, algo: algoNet, creator: creatorPart, platform: platformPart, burned: tokensOut })
    this.checkExit(shortBefore)
    return take
  }

  // ------------------------------------------------------------ payouts (fixed destinations only)

  /** Pays the creator's accrued fees in ALGO. Anyone may call; the money only goes to the creator. */
  claimCreatorFees(launchId: uint64): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    const curve = this.loadCurve(launchId)
    const amount = curve.creatorFees
    assert(amount > 0, 'nothing to claim')
    curve.creatorFees = 0
    this.curves(launchId).value = clone(curve)
    this.liabilities.value = this.liabilities.value - amount
    this.payTo(curve.creator, amount)
    emit<CreatorClaimed>({ asset: curve.asset, creator: curve.creator, amount: amount })
    this.checkExit(shortBefore)
    return amount
  }

  /**
   * Pays accrued platform fees to the fixed platform account (QwoopBuyback, which keeps the
   * treasury share and buys and burns $QWOOP with the rest). Anyone may call.
   */
  sweepPlatformFees(): uint64 {
    // a payout never makes the app shorter than it was; a shortfall from outside (a change of the
    // network's minimum balances) must not lock everyone's exits
    const shortBefore = this.shortfall()
    const amount = this.platformFees.value
    assert(amount > 0, 'nothing to sweep')
    this.platformFees.value = 0
    this.liabilities.value = this.liabilities.value - amount
    this.payTo(this.platform.value, amount)
    emit<PlatformSwept>({ platform: this.platform.value, amount: amount })
    this.checkExit(shortBefore)
    return amount
  }

  /**
   * Anyone: what this app holds above its minimum balance and everything it owes (block rewards
   * while online, ALGO sent to it by mistake) is paid to QwoopRewards, the traders' cashback. With
   * no rewards app it is booked as platform fees instead, which sweepPlatformFees pays to the
   * buyback. Either way only the surplus moves: what the app owes stays.
   */
  sweepSurplus(): uint64 {
    const self = Global.currentApplicationAddress
    const need: uint64 = self.minBalance + this.liabilities.value
    assert(self.balance > need, 'no surplus')
    const amount: uint64 = self.balance - need
    const to = this.rewards.value
    if (to === Global.zeroAddress) {
      this.platformFees.value += amount
      this.liabilities.value += amount
    } else {
      const shortBefore = this.shortfall()
      this.payTo(to, amount)
      this.checkExit(shortBefore)
    }
    emit<SurplusSwept>({ amount: amount, to: to === Global.zeroAddress ? this.platform.value : to })
    return amount
  }

  // ------------------------------------------------------------ consensus (no funds move)

  /**
   * The node operator only: registers this app's account online with the participation keys of
   * the operator's node, so the ALGO waiting in the curves helps run Algorand. Participation keys
   * vote and propose blocks; they cannot move funds. The payment in the group pays the keyreg's
   * fee: 2 ALGO makes the account eligible for block rewards (they arrive here and sweepSurplus
   * pays them to QwoopRewards, the traders' cashback), 0 registers without eligibility. Never non-participating: that
   * could not be undone.
   */
  goOnline(
    pay: gtxn.PaymentTxn,
    voteKey: bytes<32>,
    selectionKey: bytes<32>,
    stateProofKey: bytes<64>,
    voteFirst: uint64,
    voteLast: uint64,
    voteKeyDilution: uint64,
  ): void {
    this.onlyNodeOperator()
    this.checkPayment(pay)
    // the fee comes out of the operator's payment, never out of what the app owes
    const shortBefore = this.shortfallLess(pay.amount)
    itxn
      .keyRegistration({
        voteKey: voteKey,
        selectionKey: selectionKey,
        stateProofKey: stateProofKey,
        voteFirst: voteFirst,
        voteLast: voteLast,
        voteKeyDilution: voteKeyDilution,
        fee: pay.amount,
      })
      .submit()
    emit<NodeOnline>({ operator: Txn.sender, voteFirst: voteFirst, voteLast: voteLast, fee: pay.amount })
    this.checkExit(shortBefore)
  }

  /** The node operator only: takes this app's account offline (before moving or retiring the node). */
  goOffline(): void {
    this.onlyNodeOperator()
    itxn.keyRegistration({ fee: 0 }).submit()
    emit<NodeOffline>({ operator: Txn.sender })
  }

  /** The node operator only: hands the role to another account, or ends it with the zero address. */
  setNodeOperator(next: Account): void {
    this.onlyNodeOperator()
    this.nodeOperator.value = next
    emit<NodeOperatorSet>({ operator: next })
  }

  // ------------------------------------------------------------ identity (no funds, no state)

  /**
   * Anyone: makes this app's address a verified address of qwoop.algo or one of its segments
   * (e.g. launch.qwoop.algo), so wallets and explorers show every Qwoop token as created by it.
   * It only completes what the NFD's owner started: the owner must first put this address in the
   * NFD's pending addresses (u.cav.algo.a), or the registry refuses. Same call as Reti's pools.
   */
  linkToNfd(nfdAppId: uint64, nfdName: string): void {
    assert(this.nfdRegistry.value.id !== 0, 'no NFD registry on this network')
    const name = Bytes(nfdName)
    const root = Bytes('qwoop.algo')
    const segment = Bytes('.qwoop.algo')
    assert(
      name === root ||
        (name.length > segment.length && op.extract(name, name.length - segment.length, segment.length) === segment),
      'only qwoop.algo or its segments',
    )
    itxn
      .applicationCall({
        appId: this.nfdRegistry.value,
        appArgs: [Bytes('verify_nfd_addr'), name, op.itob(nfdAppId), Global.currentApplicationAddress.bytes],
        apps: [Application(nfdAppId)],
        fee: 0,
      })
      .submit()
  }

  /**
   * The launch's creator only: a 0 ALGO payment from this app to itself, with the note
   * `qwoop:attest:<launch id>:<text>`. Asset lists (Tinyman's asa-list, Pera) ask the ASA's creator
   * account for such a proof, and that account is this app. The launch id in the note says which
   * token it is for. Moves no funds and changes no state; the caller pays the fee.
   */
  attest(launchId: uint64, text: string): void {
    const curve = this.loadCurve(launchId)
    assert(Txn.sender === curve.creator, 'only the creator')
    itxn
      .payment({
        receiver: Global.currentApplicationAddress,
        amount: 0,
        note: Bytes('qwoop:attest:').concat(itoa(launchId)).concat(Bytes(':')).concat(Bytes(text)),
        fee: 0,
      })
      .submit()
  }

  // ------------------------------------------------------------ internals

  private onlyNodeOperator(): void {
    assert(this.nodeOperator.value !== Global.zeroAddress && Txn.sender === this.nodeOperator.value, 'only the node operator')
  }

  private checkPayment(pay: gtxn.PaymentTxn): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'payment must go to the factory')
    assert(pay.sender === Txn.sender, 'payment must come from the caller')
    assert(pay.rekeyTo === Global.zeroAddress, 'no rekey')
    assert(pay.closeRemainderTo === Global.zeroAddress, 'no close')
  }

  private graduationMbr(asset: Asset): uint64 {
    let mbr: uint64 = Global.assetOptInMinBalance // this app's LP opt-in
    if (!this.burnVault.value.address.isOptedIn(asset)) mbr += Global.assetOptInMinBalance
    return mbr
  }

  private holderKey(id: uint64, holder: Account): bytes {
    return op.itob(id).concat(holder.bytes)
  }

  private loadCurve(id: uint64): CurveData {
    assert(this.curves(id).exists, 'unknown token')
    return clone(this.curves(id).value)
  }

  private isWindowOpen(curve: CurveData): boolean {
    return Global.round - curve.launchRound < WINDOW_ROUNDS
  }

  /**
   * Common start of buy and sell: window closed and settled, caller's share claimed, curve open (or,
   * for a sell, a complete curve whose exit is open).
   */
  private prepareTrade(id: uint64, selling: boolean): CurveData {
    let curve = this.loadCurve(id)
    assert(!this.isWindowOpen(curve), 'window open: use deposit')
    curve = this.settleInternal(id, curve)
    assert(!curve.completed || (selling && this.isExitOpen(curve)), 'curve complete')
    if (this.deposits(this.holderKey(id, Txn.sender)).exists) {
      curve = this.claimInternal(id, curve, Txn.sender)
    }
    return curve
  }

  private depositInternal(id: uint64, curve: CurveData, depositor: Account, amount: uint64): CurveData {
    assert(amount >= MIN_WINDOW_DEPOSIT, 'deposit below minimum')
    const key = this.holderKey(id, depositor)
    const total: uint64 = this.deposits(key).get({ default: 0 }) + amount
    assert(total <= WINDOW_WALLET_CAP, 'window wallet cap')
    this.deposits(key).value = total
    curve.windowDeposits += amount
    this.liabilities.value += amount
    emit<Deposited>({
      asset: curve.asset,
      depositor: depositor,
      amount: amount,
      walletTotal: total,
      windowTotal: curve.windowDeposits,
    })
    return curve
  }

  /** Settles the window once; a no-op when already settled. The caller checks that the window is closed. */
  private settleInternal(id: uint64, curve: CurveData): CurveData {
    if (curve.settled) return curve
    curve.settled = true
    if (curve.windowDeposits === 0) {
      emit<WindowSettled>({
        asset: curve.asset,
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
    ensureBudget(SETTLE_BUDGET, OpUpFeeSource.GroupCredit)
    const q = this.quoteBuyInternal(curve, curve.windowDeposits)
    curve = this.applyBuy(curve, q)
    curve.windowTokens = q.tokensOut
    curve.windowRefund = q.refund
    const split = this.splitFee(q.fee)
    emit<WindowSettled>({
      asset: curve.asset,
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
    if (q.completesCurve) curve = this.markCompleted(curve)
    return curve
  }

  /** Pays out one depositor's share. The window must be settled and the deposit box must exist. */
  private claimInternal(id: uint64, curve: CurveData, holder: Account): CurveData {
    ensureBudget(CLAIM_BUDGET, OpUpFeeSource.GroupCredit)
    const key = this.holderKey(id, holder)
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
      // last claim: the refund rounding dust joins the coin's liquidity fund (still a liability);
      // after graduation the fund is spent, so the dust goes to the platform fees instead
      const dust: uint64 = curve.windowRefund - curve.windowRefundPaid
      if (curve.graduated) {
        this.platformFees.value += dust
      } else {
        curve.liquidityFund += dust
      }
    }
    emit<WindowClaimed>({ asset: curve.asset, holder: holder, deposit: deposit, tokens: tokens, refund: refund, locked: locked })
    if (payout > 0) this.payTo(holder, payout)
    return curve
  }

  /** A complete curve that never graduated, EXIT_DELAY_SECONDS on: sells are open again. */
  private isExitOpen(curve: CurveData): boolean {
    return curve.completed && !curve.graduated && Global.latestTimestamp >= curve.completedAt + EXIT_DELAY_SECONDS
  }

  /**
   * The call is top level (not from another app) and the group holds no other app call except to
   * this app: no swap can come before or after it in the same group.
   */
  private assertNoSwapAround(): void {
    assert(Global.callerApplicationId === 0, 'call it directly, not from an app')
    for (let i: uint64 = 0; i < Global.groupSize; i++) {
      if (i !== Txn.groupIndex && op.GTxn.typeEnum(i) === TransactionType.ApplicationCall) {
        assert(op.GTxn.applicationId(i) === Global.currentApplicationId, 'no other app call in the group')
      }
    }
  }

  private markCompleted(curve: CurveData): CurveData {
    curve.completed = true
    curve.completedAt = Global.latestTimestamp
    emit<CurveCompleted>({
      asset: curve.asset,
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
    ensureBudget(QUOTE_BUDGET, OpUpFeeSource.GroupCredit)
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
      ensureBudget(OVERSHOOT_BUDGET, OpUpFeeSource.GroupCredit)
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

  private emitTraded(trader: Account, isBuy: boolean, algo: uint64, tokens: uint64, fee: uint64, curve: CurveData): void {
    const split = this.splitFee(fee)
    emit<Traded>({
      asset: curve.asset,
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

  /** sqrt(r1 * r2) of the pool, rounded up, and its issued LP (the locked value is measured with these). */
  private poolValue(pool: Account): [uint64, uint64] {
    const [, issued] = this.poolValueFloor(pool)
    const [r1, r2] = this.poolReserves(pool)
    return [ceilSqrt(BigUint(r1) * BigUint(r2)), issued]
  }

  /** sqrt(r1 * r2) of the pool, rounded down, and its issued LP (the current value is measured with these). */
  private poolValueFloor(pool: Account): [uint64, uint64] {
    const [r1, r2] = this.poolReserves(pool)
    const tm = this.tinyman.value
    const [issued, hasIssued] = op.AppLocal.getExUint64(pool, tm, Bytes('issued_pool_tokens'))
    assert(hasIssued && issued > 0, 'pool has no liquidity')
    return [toU64(op.bsqrt(BigUint(r1) * BigUint(r2))), issued]
  }

  private poolReserves(pool: Account): [uint64, uint64] {
    const tm = this.tinyman.value
    const [r1, has1] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_1_reserves'))
    const [r2, has2] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_2_reserves'))
    assert(has1 && has2, 'pool reserves missing')
    return [r1, r2]
  }

  /** Sends tokens to the BurnVault, opting it in first if it has to. */
  private burnTokens(asset: Asset, amount: uint64, vaultNeedsOptIn: boolean): void {
    const vault = this.burnVault.value.address
    if (vaultNeedsOptIn) {
      itxn.submitGroup(
        itxn.payment({ receiver: vault, amount: Global.assetOptInMinBalance, fee: 0 }),
        itxn.applicationCall({
          appId: this.burnVault.value,
          // BurnVault.optIn(pay,uint64)void: an Asset argument is its uint64 id in the ABI (checked against BurnVault's ARC-56)
          appArgs: [methodSelector('optIn(pay,uint64)void'), op.itob(asset.id)],
          assets: [asset],
          fee: 0,
        }),
      )
    }
    itxn.assetTransfer({ xferAsset: asset, assetReceiver: vault, assetAmount: amount, fee: 0 }).submit()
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

  /**
   * Defense in depth on the ways money comes in (launch, deposit, buy): the app must hold at least
   * what it owes, above its minimum balance.
   */
  private checkSolvency(): void {
    const self = Global.currentApplicationAddress
    assert(self.balance >= self.minBalance, 'below minimum balance')
    assert(self.balance - self.minBalance >= this.liabilities.value, 'insolvent')
  }

  /** How much the app is short of its minimum balance plus what it owes; 0 when solvent. */
  private shortfall(): uint64 {
    return this.shortfallLess(0)
  }

  /** The shortfall as if `received` (a payment of this group, already in the balance) had not come. */
  private shortfallLess(received: uint64): uint64 {
    const self = Global.currentApplicationAddress
    const have: uint64 = self.balance - received
    const need: uint64 = self.minBalance + this.liabilities.value
    return need > have ? need - have : 0
  }

  /** On the ways out: the call may not leave the app shorter than it found it. */
  private checkExit(shortBefore: uint64): void {
    assert(this.shortfall() <= shortBefore, 'insolvent')
  }
}
