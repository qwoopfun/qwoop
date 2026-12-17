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
  TransactionType,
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
import type { biguint, uint64 } from '@algorandfoundation/algorand-typescript'
import { sizeOf } from '@algorandfoundation/algorand-typescript/arc4'
import { tinymanPoolAddress } from '../lib/tinyman.algo'

/**
 * QwoopOrders (`qwoop-orders/2`): limit orders on Tinyman v2 (asset, ALGO) pools, for anyone, on
 * any asset with such a pool. Plan and decisions: docs/LIMIT-ORDERS.md (Lucian, Dec 15, 2026).
 *
 * Version 2 (Dec 16, after the second review, review notes of 16 Dec O1, O2):
 * the opt-in to a new asset is paid by its caller, exactly the holding's minimum balance, in the same
 * group. Version 1 paid it from a reserve (ALGO above the orders' funds), which anyone could drain for
 * ~0.4 ALGO of fees by opting the app in to existing pools (O1), and which would also have spent a
 * surplus left by a fall in the box minimum balance that the fixed refunds still owe (O2). There is no
 * reserve any more: no method spends ALGO that is not an order's, and ALGO sent here by plain payments
 * stays here. Every state-changing call also refuses to rekey its sender. Everything else is as in v1.
 *
 *  - `placeBuy`: the owner sends ALGO; the order buys the asset with it once that gives at least
 *    `minOut` base units of the asset (the limit price is minOut / ALGO in, after the 1% fee).
 *  - `placeSell`: the owner sends the asset; the order sells all of it once that gives the owner at
 *    least `minOut` microALGO after the 1% fee. Refused for an asset with a freeze or clawback
 *    address, or frozen by default: its issuer could freeze or take the tokens held here.
 *  - `fill`: anyone, while the order is live. The app computes the asset's one canonical Tinyman v2
 *    pool itself (no pool is ever taken from the caller), swaps with the order's minimum (Tinyman
 *    refuses a smaller output, and the app checks it again), and sends everything the swap gives
 *    (not only the minimum) to the owner, with the box refund. The 1% fee goes to the treasury
 *    fixed at create; the execution deposit pays the caller, who pays the fees of the call and its
 *    inner transactions (fee pooling). The group may hold no other app call, so no swap can sit
 *    around a fill in the same group.
 *  - `cancel`: the owner, at any time: everything back (funds, box refund, deposit). No fee.
 *  - `expire`: anyone, once the order expired: funds and box refund to the owner, the deposit to
 *    the caller.
 *  - `optIn`: anyone, once per asset with a live Tinyman v2 pool: the caller pays the holding's
 *    minimum balance (`Global.assetOptInMinBalance`, 0.1 ALGO today) to the app in the same group,
 *    exactly, and the app opts in. The app's free ALGO is unchanged by it; the orders' funds are never
 *    touched. The first order on a new asset carries this opt-in (the API builds it into the group).
 *
 * Expiry: the owner picks it, at most MAX_ORDER_SECONDS (30 days) ahead (the UI offers 7 days by
 * default). The fee is FEE_BPS (1%), taken only on a fill: a buy pays it on the ALGO in, a sell on
 * the ALGO out. Orders fill whole or not at all.
 *
 * Invariant, checked by the tests: the app's ALGO above its minimum balance never falls below
 * `escrowedAlgo` (the ALGO of open buy orders plus every open order's deposit), and its holding of
 * each asset never falls below the tokens of its open sell orders. ALGO above `escrowedAlgo` (plain
 * payments, a surplus from a lower box minimum) is never spent by any method.
 *
 * Immutable: no update, no delete, no admin; after the create nobody has any power over the app.
 * ALGO and tokens leave only to an order's owner, to the pool in a fill, to the treasury (the fee),
 * to a fill's or an expiry's caller (the deposit), or as the 0-amount opt-in to itself (paid for by
 * its caller).
 *
 * Caveats (the UI and the keeper show or check them):
 *  - An owner who opted out of the asset gets no tokens: a buy cannot fill and a sell cannot be
 *    expired or cancelled until the owner opts in again (cancel of a buy pays ALGO only).
 *  - A buy of an asset that can freeze is safe for the ALGO (cancel always pays it back), but its
 *    fill fails while this app's holding of the asset is frozen.
 *  - Fills are best effort: the keeper fills when the price allows, anyone else may too.
 *  - Order ids race like the locker's: two orders in the same round compete for the same id, and
 *    the loser fails on its box reference (resend it).
 */

/** The Terminal fee, 1%: the same as every swap on the Qwoop Terminal (no discounts, Lucian, Dec 12). */
export const FEE_BPS: uint64 = 100
const BPS: uint64 = 10_000
/** Longest order: 30 days. */
export const MAX_ORDER_SECONDS: uint64 = 2_592_000
/** Paid with every order; a fill or an expiry pays it to its caller, a cancel back to the owner. */
export const EXEC_DEPOSIT: uint64 = 10_000
/** Smallest buy (ALGO in) and smallest sell (ALGO the owner wants out): 1 ALGO. */
export const MIN_ORDER_ALGO: uint64 = 1_000_000

export const SIDE_BUY: uint64 = 0
export const SIDE_SELL: uint64 = 1

// Box MBR: 2,500 + 400 x (key + value) microAlgo
const BOX_FLAT_MBR: uint64 = 2_500
const BOX_BYTE_MBR: uint64 = 400

export type OrderRecord = {
  owner: Account
  /** SIDE_BUY or SIDE_SELL. */
  side: uint64
  /** The ASA traded against ALGO. */
  asset: uint64
  /** microALGO for a buy, base units of the asset for a sell. */
  amountIn: uint64
  /** Base units of the asset for a buy, microALGO to the owner (after the fee) for a sell. */
  minOut: uint64
  /** Block timestamp (unix seconds) from which the order can no longer fill. */
  expiresAt: uint64
  /** Block timestamp of the order. */
  createdAt: uint64
}

type OrderPlaced = { id: uint64; owner: Account; side: uint64; asset: uint64; amountIn: uint64; minOut: uint64; expiresAt: uint64 }
type OrderFilled = { id: uint64; owner: Account; side: uint64; asset: uint64; amountIn: uint64; out: uint64; fee: uint64; filler: Account }
type OrderClosed = { id: uint64; owner: Account; expired: boolean }
type AssetOptedIn = { asset: uint64 }

/** MBR of one order box: prefix 'o' + 8-byte id, an OrderRecord. */
function orderBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + sizeOf<OrderRecord>())
}

/** btoi fails on more than 8 bytes, so an overflow aborts the call instead of wrapping. */
function toU64(v: biguint): uint64 {
  return op.btoi(Bytes(v))
}

/** floor(a * b / c) without 64-bit overflow. */
function mulDivFloor(a: uint64, b: uint64, c: uint64): uint64 {
  return toU64((BigUint(a) * BigUint(b)) / BigUint(c))
}

/** ceil(a * b / c) without 64-bit overflow. */
function mulDivCeil(a: uint64, b: uint64, c: uint64): uint64 {
  return toU64((BigUint(a) * BigUint(b) + BigUint(c) - BigUint(1)) / BigUint(c))
}

/** The fee of a fill on `amount` microALGO. */
export function feeOf(amount: uint64): uint64 {
  return mulDivFloor(amount, FEE_BPS, BPS)
}

/**
 * The pool output a sell must get so that, after the fee, the owner has at least `minOut`:
 * ceil(minOut × BPS / (BPS − FEE_BPS)). With x at least that, x − floor(x × FEE_BPS / BPS) ≥ minOut.
 */
export function sellPoolMin(minOut: uint64): uint64 {
  return mulDivCeil(minOut, BPS, BPS - FEE_BPS)
}

export class QwoopOrders extends Contract {
  /** The Tinyman v2 app whose pools the orders trade on. */
  tinyman = GlobalState<Application>({ key: 'tm' })
  /** Where the fee goes, fixed at create. */
  treasury = GlobalState<Account>({ key: 'tr' })
  /** Orders ever placed; also the next order id. */
  orderCount = GlobalState<uint64>({ key: 'n', initialValue: 0 })
  /** Orders still open. */
  openOrders = GlobalState<uint64>({ key: 'o', initialValue: 0 })
  /** ALGO held for open orders: buy amounts plus deposits. Nothing ever spends what sits above it. */
  escrowedAlgo = GlobalState<uint64>({ key: 'e', initialValue: 0 })
  /** Lifetime totals, for the stats page. */
  filledCount = GlobalState<uint64>({ key: 'fc', initialValue: 0 })
  feesPaid = GlobalState<uint64>({ key: 'fp', initialValue: 0 })

  /** key: order id */
  orders = BoxMap<uint64, OrderRecord>({ keyPrefix: 'o' })

  @abimethod({ onCreate: 'require' })
  createApplication(tinyman: Application, treasury: Account): void {
    assert(tinyman.id !== 0, 'no Tinyman app')
    assert(treasury !== Global.zeroAddress, 'no treasury')
    this.tinyman.value = tinyman
    this.treasury.value = treasury
  }

  // ------------------------------------------------------------ views

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-orders/2'
  }

  /** What a place payment adds on top of a buy's ALGO (all of a sell's payment): box MBR + deposit. */
  @readonly
  placeCost(): uint64 {
    return orderBoxMbr() + EXEC_DEPOSIT
  }

  /** The exact payment `optIn` takes: the minimum balance of one asset holding (0.1 ALGO today). */
  @readonly
  optInCost(): uint64 {
    return Global.assetOptInMinBalance
  }

  @readonly
  isOptedIn(asset: Asset): boolean {
    return Global.currentApplicationAddress.isOptedIn(asset)
  }

  @readonly
  getOrder(id: uint64): OrderRecord {
    assert(this.orders(id).exists, 'unknown order')
    return clone(this.orders(id).value)
  }

  // ------------------------------------------------------------ methods

  /**
   * Opts this app into an asset with a live Tinyman v2 pool. Anyone; `pay` brings exactly the
   * holding's minimum balance, so the app's free ALGO is the same after the call as before it.
   */
  optIn(pay: gtxn.PaymentTxn, asset: Asset): void {
    this.noRekey()
    this.checkPayment(pay)
    assert(pay.amount === Global.assetOptInMinBalance, 'payment must be exactly optInCost')
    const self = Global.currentApplicationAddress
    assert(!self.isOptedIn(asset), 'already opted in')
    // only assets an order can trade: a holding the app never fills on would be paid for nothing
    this.reserves(tinymanPoolAddress(this.tinyman.value.id, asset.id))
    itxn.assetTransfer({ xferAsset: asset, assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
    emit<AssetOptedIn>({ asset: asset.id })
  }

  /**
   * A limit buy: `pay` brings the ALGO to spend plus placeCost; the order fills once it gives at
   * least `minOut` base units of `asset`. Returns the order id.
   */
  placeBuy(pay: gtxn.PaymentTxn, asset: Asset, minOut: uint64, expiresAt: uint64): uint64 {
    this.noRekey()
    this.checkPayment(pay)
    assert(pay.amount >= this.placeCost() + MIN_ORDER_ALGO, 'buy below the minimum')
    const amountIn: uint64 = pay.amount - this.placeCost()
    assert(minOut > 0, 'no minimum out')
    // the fill receives the asset here first
    assert(Global.currentApplicationAddress.isOptedIn(asset), 'asset not opted in')
    this.checkExpiry(expiresAt)
    this.escrowedAlgo.value = this.escrowedAlgo.value + amountIn + EXEC_DEPOSIT
    return this.record(SIDE_BUY, asset.id, amountIn, minOut, expiresAt)
  }

  /**
   * A limit sell: `axfer` brings the tokens, `pay` exactly placeCost; the order fills once it gives
   * the owner at least `minOut` microALGO after the fee. Returns the order id.
   */
  placeSell(axfer: gtxn.AssetTransferTxn, pay: gtxn.PaymentTxn, minOut: uint64, expiresAt: uint64): uint64 {
    this.noRekey()
    const self = Global.currentApplicationAddress
    assert(axfer.assetReceiver === self, 'tokens must go to the app')
    assert(axfer.sender === Txn.sender, 'tokens must come from the caller')
    assert(axfer.assetSender === Global.zeroAddress, 'no clawback transfer')
    assert(axfer.assetCloseTo === Global.zeroAddress, 'no close')
    assert(axfer.rekeyTo === Global.zeroAddress, 'no rekey')
    assert(axfer.assetAmount > 0, 'nothing to sell')
    const asset = axfer.xferAsset
    assert(asset.freeze === Global.zeroAddress, 'asset can be frozen: no sell orders')
    assert(asset.clawback === Global.zeroAddress, 'asset has a clawback: no sell orders')
    assert(!asset.defaultFrozen, 'asset frozen by default: no sell orders')
    this.checkPayment(pay)
    assert(pay.amount === this.placeCost(), 'payment must be exactly placeCost')
    assert(minOut >= MIN_ORDER_ALGO, 'sell below the minimum')
    this.checkExpiry(expiresAt)
    this.escrowedAlgo.value = this.escrowedAlgo.value + EXEC_DEPOSIT
    return this.record(SIDE_SELL, asset.id, axfer.assetAmount, minOut, expiresAt)
  }

  /** Fills a live order at its limit or better. Anyone; a top-level call with no other app call in the group. */
  fill(id: uint64): void {
    this.noRekey()
    assert(Global.callerApplicationId === 0, 'call it directly, not from an app')
    for (let i: uint64 = 0; i < Global.groupSize; i++) {
      if (i !== Txn.groupIndex) assert(op.GTxn.typeEnum(i) !== TransactionType.ApplicationCall, 'no other app call in the group')
    }
    assert(this.orders(id).exists, 'unknown order')
    const rec = clone(this.orders(id).value)
    assert(Global.latestTimestamp < rec.expiresAt, 'order expired')

    const self = Global.currentApplicationAddress
    const token = Asset(rec.asset)
    const pool = tinymanPoolAddress(this.tinyman.value.id, rec.asset)
    this.reserves(pool)

    let out: uint64 = 0
    let fee: uint64 = 0
    if (rec.side === SIDE_BUY) {
      fee = feeOf(rec.amountIn)
      const before = token.balance(self)
      this.swapAlgoIn(pool, token, rec.amountIn - fee, rec.minOut)
      out = token.balance(self) - before
      assert(out >= rec.minOut, 'below the limit')
    } else {
      const before = self.balance
      this.swapTokenIn(pool, token, rec.amountIn, sellPoolMin(rec.minOut))
      const got: uint64 = self.balance - before
      fee = feeOf(got)
      out = got - fee
      assert(out >= rec.minOut, 'below the limit')
    }

    // the box goes first: its MBR is free before the refund leaves (close also releases the escrow)
    this.close(id, rec)
    if (rec.side === SIDE_BUY) {
      itxn.submitGroup(
        itxn.assetTransfer({ xferAsset: token, assetReceiver: rec.owner, assetAmount: out, fee: 0 }),
        itxn.payment({ receiver: rec.owner, amount: orderBoxMbr(), fee: 0 }),
      )
    } else {
      itxn.payment({ receiver: rec.owner, amount: out + orderBoxMbr(), fee: 0 }).submit()
    }
    if (fee > 0) itxn.payment({ receiver: this.treasury.value, amount: fee, fee: 0 }).submit()
    itxn.payment({ receiver: Txn.sender, amount: EXEC_DEPOSIT, fee: 0 }).submit()
    this.filledCount.value = this.filledCount.value + 1
    this.feesPaid.value = this.feesPaid.value + fee
    emit<OrderFilled>({ id: id, owner: rec.owner, side: rec.side, asset: rec.asset, amountIn: rec.amountIn, out: out, fee: fee, filler: Txn.sender })
  }

  /** The owner closes an order at any time and gets everything back: funds, box MBR, deposit. */
  cancel(id: uint64): void {
    this.noRekey()
    assert(this.orders(id).exists, 'unknown order')
    const rec = clone(this.orders(id).value)
    assert(Txn.sender === rec.owner, 'only the owner')
    this.close(id, rec)
    this.refund(rec, EXEC_DEPOSIT)
    emit<OrderClosed>({ id: id, owner: rec.owner, expired: false })
  }

  /** Anyone, once an order expired: funds and box MBR back to the owner, the deposit to the caller. */
  expire(id: uint64): void {
    this.noRekey()
    assert(this.orders(id).exists, 'unknown order')
    const rec = clone(this.orders(id).value)
    assert(Global.latestTimestamp >= rec.expiresAt, 'not expired')
    this.close(id, rec)
    this.refund(rec, 0)
    itxn.payment({ receiver: Txn.sender, amount: EXEC_DEPOSIT, fee: 0 }).submit()
    emit<OrderClosed>({ id: id, owner: rec.owner, expired: true })
  }

  // ------------------------------------------------------------ internals

  private record(side: uint64, asset: uint64, amountIn: uint64, minOut: uint64, expiresAt: uint64): uint64 {
    const id = this.orderCount.value
    assert(!this.orders(id).exists, 'order id taken')
    this.orders(id).value = {
      owner: Txn.sender,
      side: side,
      asset: asset,
      amountIn: amountIn,
      minOut: minOut,
      expiresAt: expiresAt,
      createdAt: Global.latestTimestamp,
    }
    this.orderCount.value = id + 1
    this.openOrders.value = this.openOrders.value + 1
    emit<OrderPlaced>({ id: id, owner: Txn.sender, side: side, asset: asset, amountIn: amountIn, minOut: minOut, expiresAt: expiresAt })
    return id
  }

  /** Deletes the box and books the order closed. Its funds still sit here until the caller pays them out. */
  private close(id: uint64, rec: OrderRecord): void {
    this.orders(id).delete()
    this.openOrders.value = this.openOrders.value - 1
    if (rec.side === SIDE_BUY) {
      this.escrowedAlgo.value = this.escrowedAlgo.value - rec.amountIn - EXEC_DEPOSIT
    } else {
      this.escrowedAlgo.value = this.escrowedAlgo.value - EXEC_DEPOSIT
    }
  }

  /** Pays a closed order's funds and box MBR back to its owner, plus `deposit` microALGO. */
  private refund(rec: OrderRecord, deposit: uint64): void {
    if (rec.side === SIDE_BUY) {
      itxn.payment({ receiver: rec.owner, amount: rec.amountIn + orderBoxMbr() + deposit, fee: 0 }).submit()
    } else {
      itxn.submitGroup(
        itxn.assetTransfer({ xferAsset: Asset(rec.asset), assetReceiver: rec.owner, assetAmount: rec.amountIn, fee: 0 }),
        itxn.payment({ receiver: rec.owner, amount: orderBoxMbr() + deposit, fee: 0 }),
      )
    }
  }

  /** Tinyman v2 fixed-input swap of `amount` microALGO into the pool, `poolMinOut` asset units at least. */
  private swapAlgoIn(pool: Account, token: Asset, amount: uint64, poolMinOut: uint64): void {
    itxn.submitGroup(
      itxn.payment({ receiver: pool, amount: amount, fee: 0 }),
      itxn.applicationCall({
        appId: this.tinyman.value,
        appArgs: [Bytes('swap'), Bytes('fixed-input'), op.itob(poolMinOut)],
        accounts: [pool],
        assets: [token],
        fee: 0,
      }),
    )
  }

  /** Tinyman v2 fixed-input swap of `amount` asset units into the pool, `poolMinOut` microALGO at least. */
  private swapTokenIn(pool: Account, token: Asset, amount: uint64, poolMinOut: uint64): void {
    itxn.submitGroup(
      itxn.assetTransfer({ xferAsset: token, assetReceiver: pool, assetAmount: amount, fee: 0 }),
      itxn.applicationCall({
        appId: this.tinyman.value,
        appArgs: [Bytes('swap'), Bytes('fixed-input'), op.itob(poolMinOut)],
        accounts: [pool],
        assets: [token],
        fee: 0,
      }),
    )
  }

  /** The pool's reserves [asset, ALGO]; fails when the pool does not exist or is empty. */
  private reserves(pool: Account): [uint64, uint64] {
    const tm = this.tinyman.value
    const [r1, has1] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_1_reserves'))
    const [r2, has2] = op.AppLocal.getExUint64(pool, tm, Bytes('asset_2_reserves'))
    assert(has1 && has2 && r1 > 0 && r2 > 0, 'no live Tinyman pool')
    return [r1, r2]
  }

  private checkPayment(pay: gtxn.PaymentTxn): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'payment must go to the app')
    assert(pay.sender === Txn.sender, 'payment must come from the caller')
    assert(pay.closeRemainderTo === Global.zeroAddress, 'no close')
    assert(pay.rekeyTo === Global.zeroAddress, 'no rekey')
  }

  /** Hygiene: no call here hands its sender's account to another key. */
  private noRekey(): void {
    assert(Txn.rekeyTo === Global.zeroAddress, 'no rekey')
  }

  private checkExpiry(expiresAt: uint64): void {
    const now = Global.latestTimestamp
    assert(expiresAt > now, 'expiry must be in the future')
    assert(expiresAt <= now + MAX_ORDER_SECONDS, 'expiry more than 30 days ahead')
  }
}
