import { Asset, BoxMap, Contract, Global, GlobalState, Txn, assert, clone, emit, gtxn, itxn, readonly } from '@algorandfoundation/algorand-typescript'
import type { Account, uint64 } from '@algorandfoundation/algorand-typescript'
import { sizeOf } from '@algorandfoundation/algorand-typescript/arc4'

/**
 * QwoopLocker: time-locks for any ASA (team tokens, LP tokens, a creator's bag), with no way out
 * before the date and no way out for anyone but the owner after it.
 *
 *  - `lock`: anyone locks any amount (> 0) of any ASA until `unlockAt` (a block timestamp, unix
 *    seconds, later than now and at most MAX_LOCK_SECONDS ahead). The tokens arrive in an asset
 *    transfer from the caller to this app, right before the call; a payment from the caller, right
 *    before the call too, covers exactly the minimum balance of the lock's box (lockBoxMbr). The
 *    caller owns the lock. Each lock gets the next id (0, 1, 2, ...) and a box keyed by it.
 *  - `withdraw`: the owner, once the latest block timestamp has reached `unlockAt`, takes the whole
 *    amount back; the box is deleted and its minimum balance is refunded to the owner. No partial
 *    and no early withdrawal, ever, by anyone.
 *  - `extend`: the owner moves `unlockAt` later (never earlier), within the same cap from now.
 *  - `optIn`: the first lock of an ASA needs this app opted in BEFORE the tokens arrive, so the
 *    group starts with optIn (a payment of exactly optInCost: the 0.1 ALGO asset holding plus the
 *    asset's total box). Anyone may call it, once per ASA. It refuses an ASA with a clawback address
 *    and an ASA that is frozen by default (see "Refused ASAs" below).
 *
 * First lock of an ASA, one atomic group:
 *   [pay optInCost, optIn(asset), axfer amount, pay lockBoxMbr, lock(unlockAt)]
 * Next locks of it:
 *   [axfer amount, pay lockBoxMbr, lock(unlockAt)]
 * Several locks may share a group (a vesting schedule): each lock reads only the two transactions
 * right before it, so no transfer can be counted twice.
 *
 * Immutable: no update, no delete, no admin, no stored privileged address, and the creator has no
 * power after the create. The only inner transactions are: the 0-amount opt-in to itself, and, in
 * withdraw, the lock's tokens and its box refund to the lock's owner. Inner fees are 0: the caller
 * pays them through fee pooling (optIn sends 1 inner transaction, withdraw 2, lock and extend none).
 *
 * What stays in this app for good, by design:
 *  - the 0.1 ALGO holding minimum balance of each ASA it was opted into, and that ASA's total box
 *    (other locks may hold the same ASA, and an opt-out would need the holding at 0): a lock of an
 *    ASA whose locks were all withdrawn pays only lockBoxMbr again, never a second opt-in;
 *  - tokens sent here by a plain transfer, outside `lock`: no lock owns them, so nothing can ever
 *    move them (the app's holding is then above the asset's total; they are as good as burned);
 *  - ALGO sent here outside optIn / lock (the payments are exact, so only a plain payment can do
 *    it): no code path pays it out.
 * Its own account MBR (0.1 ALGO) is funded once by the deployer.
 *
 * Refused ASAs (version 2; version 1 accepted them, security review 16 Dec, findings L1-L3):
 *  - CLAWBACK: an ASA with a clawback address is refused at optIn, so it can never be locked here.
 *    The locks of an ASA share one holding of this app: with a clawback, its issuer could lock,
 *    claw its own tokens back out of the locker (the locks stay recorded), clear the clawback so
 *    the token looks clean, then withdraw its expired locks with the tokens other users locked
 *    later. A cleared clawback can never be set again (protocol rule), so an ASA that passes optIn
 *    stays without one for good, and the app's holding can never fall below the asset's total.
 *  - DEFAULT FROZEN: an ASA frozen by default is refused at optIn. An owner who opted out during
 *    the lock would get a frozen holding back, and with the freeze address cleared nobody could
 *    ever unfreeze it: the withdrawal would fail forever.
 * Defence in depth: `lock` also checks that the app holds at least the asset's new total after the
 * transfer, so no lock is ever recorded against tokens the app does not have.
 *
 * Caveats (the UI must show them before a lock):
 *  - FREEZE: if the freeze account freezes this app's holding of an ASA, its withdrawals fail until
 *    the holding is unfrozen; the tokens stay here meanwhile. A frozen owner's holding blocks its
 *    own withdrawal the same way.
 *  - The owner must be opted into the ASA to withdraw (an opted-out owner opts in again first).
 *  - The lock id is the counter at send time: two locks sent in the same round race for it, and
 *    the one that loses fails on its box reference (resend it).
 */

/** Longest lock: 10 years, counted as 3,652 days (3,650 plus the leap days of a typical decade, rounded down). */
export const MAX_LOCK_SECONDS: uint64 = 315_532_800

// Box MBR: 2,500 + 400 x (key + value) microAlgo
const BOX_FLAT_MBR: uint64 = 2_500
const BOX_BYTE_MBR: uint64 = 400

export type LockRecord = {
  owner: Account
  /** The ASA id. */
  asset: uint64
  /** Base units of the ASA, all of it withdrawn at once. */
  amount: uint64
  /** Block timestamp (unix seconds) from which the owner may withdraw. */
  unlockAt: uint64
  /** Block timestamp of the lock. */
  createdAt: uint64
}

type Locked = { id: uint64; owner: Account; asset: uint64; amount: uint64; unlockAt: uint64 }
type Unlocked = { id: uint64; owner: Account; asset: uint64; amount: uint64 }
type Extended = { id: uint64; owner: Account; previousUnlockAt: uint64; unlockAt: uint64 }
type AssetOptedIn = { asset: uint64 }

/** MBR of one lock box: prefix 'l' + 8-byte id, a LockRecord. */
function lockBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + sizeOf<LockRecord>())
}

/** MBR of one per-asset total box: prefix 't' + 8-byte asset id, a uint64. */
function totalBoxMbr(): uint64 {
  return BOX_FLAT_MBR + BOX_BYTE_MBR * (1 + 8 + 8)
}

/** Exact payment `optIn` expects: the holding minimum balance plus the asset's total box. */
function optInCost(): uint64 {
  return Global.assetOptInMinBalance + totalBoxMbr()
}

export class QwoopLocker extends Contract {
  /** Locks ever made; also the next lock id. */
  lockCount = GlobalState<uint64>({ key: 'n', initialValue: 0 })
  /** Locks not withdrawn yet. */
  openLocks = GlobalState<uint64>({ key: 'o', initialValue: 0 })

  /** key: lock id */
  locks = BoxMap<uint64, LockRecord>({ keyPrefix: 'l' })
  /** key: ASA id; value: base units of it in open locks. Exists once the app is opted into the ASA. */
  totals = BoxMap<uint64, uint64>({ keyPrefix: 't' })

  // ------------------------------------------------------------ views

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-locker/2'
  }

  /** Exact payment `lock` expects. */
  @readonly
  lockBoxMbr(): uint64 {
    return lockBoxMbr()
  }

  /** Exact payment `optIn` expects (the first lock of an ASA). */
  @readonly
  optInCost(): uint64 {
    return optInCost()
  }

  /** Whether this app can receive the ASA already (no optIn needed in the group). */
  @readonly
  isOptedIn(asset: Asset): boolean {
    return this.totals(asset.id).exists
  }

  @readonly
  getLock(id: uint64): LockRecord {
    assert(this.locks(id).exists, 'unknown lock')
    return clone(this.locks(id).value)
  }

  /** Base units of the ASA in open locks (0 for an ASA never locked). */
  @readonly
  totalLocked(asset: Asset): uint64 {
    return this.totals(asset.id).get({ default: 0 })
  }

  // ------------------------------------------------------------ methods

  /**
   * Opts this app into an ASA, so it can receive it. Anyone; once per ASA; `pay` is exactly optInCost.
   * Refuses an ASA with a clawback address or frozen by default (see the header).
   */
  optIn(pay: gtxn.PaymentTxn, asset: Asset): void {
    const self = Global.currentApplicationAddress
    this.checkCall()
    this.checkPayment(pay)
    assert(pay.amount === optInCost(), 'payment must be exactly optInCost')
    assert(asset.clawback === Global.zeroAddress, 'asset has a clawback address: refused')
    assert(!asset.defaultFrozen, 'asset is frozen by default: refused')
    assert(!self.isOptedIn(asset), 'already opted in')
    assert(!this.totals(asset.id).exists, 'already opted in')
    this.totals(asset.id).value = 0
    itxn.assetTransfer({ xferAsset: asset, assetReceiver: self, assetAmount: 0, fee: 0 }).submit()
    emit<AssetOptedIn>({ asset: asset.id })
  }

  /**
   * Locks the tokens of `axfer` until `unlockAt`; the caller owns the lock. `pay` is exactly
   * lockBoxMbr. Returns the lock id.
   */
  lock(axfer: gtxn.AssetTransferTxn, pay: gtxn.PaymentTxn, unlockAt: uint64): uint64 {
    const self = Global.currentApplicationAddress
    this.checkCall()
    assert(axfer.assetReceiver === self, 'tokens must go to the locker')
    assert(axfer.sender === Txn.sender, 'tokens must come from the caller')
    // a clawback transfer moves someone else's tokens: refused, the caller locks only its own
    assert(axfer.assetSender === Global.zeroAddress, 'no clawback transfer')
    assert(axfer.assetCloseTo === Global.zeroAddress, 'no close')
    assert(axfer.rekeyTo === Global.zeroAddress, 'no rekey')
    assert(axfer.assetAmount > 0, 'nothing to lock')
    this.checkPayment(pay)
    assert(pay.amount === lockBoxMbr(), 'payment must be exactly lockBoxMbr')
    this.checkUnlockAt(unlockAt)

    const asset = axfer.xferAsset
    // the transfer above only succeeds once the app is opted in, and only optIn opts it in
    assert(this.totals(asset.id).exists, 'asset not opted in')

    // defence in depth: the app holds every token its open locks of this ASA record, this one included
    const newTotal: uint64 = this.totals(asset.id).value + axfer.assetAmount
    assert(asset.balance(self) >= newTotal, 'locker holds less than its locks')

    const id = this.lockCount.value
    assert(!this.locks(id).exists, 'lock id taken')
    this.locks(id).value = {
      owner: Txn.sender,
      asset: asset.id,
      amount: axfer.assetAmount,
      unlockAt: unlockAt,
      createdAt: Global.latestTimestamp,
    }
    this.totals(asset.id).value = newTotal
    this.lockCount.value = id + 1
    this.openLocks.value = this.openLocks.value + 1
    emit<Locked>({ id: id, owner: Txn.sender, asset: asset.id, amount: axfer.assetAmount, unlockAt: unlockAt })
    return id
  }

  /** The owner takes the whole lock back once it is unlocked; the box MBR is refunded to the owner. */
  withdraw(id: uint64): void {
    this.checkCall()
    assert(this.locks(id).exists, 'unknown lock')
    const rec = clone(this.locks(id).value)
    assert(Txn.sender === rec.owner, 'only the owner')
    assert(Global.latestTimestamp >= rec.unlockAt, 'still locked')

    // the box goes first: its MBR is free before the refund leaves
    this.locks(id).delete()
    this.totals(rec.asset).value = this.totals(rec.asset).value - rec.amount
    this.openLocks.value = this.openLocks.value - 1
    itxn.submitGroup(
      itxn.assetTransfer({ xferAsset: Asset(rec.asset), assetReceiver: rec.owner, assetAmount: rec.amount, fee: 0 }),
      itxn.payment({ receiver: rec.owner, amount: lockBoxMbr(), fee: 0 }),
    )
    emit<Unlocked>({ id: id, owner: rec.owner, asset: rec.asset, amount: rec.amount })
  }

  /** The owner moves the unlock time later, never earlier, at most MAX_LOCK_SECONDS from now. */
  extend(id: uint64, newUnlockAt: uint64): void {
    this.checkCall()
    assert(this.locks(id).exists, 'unknown lock')
    const rec = clone(this.locks(id).value)
    assert(Txn.sender === rec.owner, 'only the owner')
    assert(newUnlockAt > rec.unlockAt, 'only later')
    this.checkUnlockAt(newUnlockAt)
    const previous = rec.unlockAt
    rec.unlockAt = newUnlockAt
    this.locks(id).value = clone(rec)
    emit<Extended>({ id: id, owner: rec.owner, previousUnlockAt: previous, unlockAt: newUnlockAt })
  }

  // ------------------------------------------------------------ internals

  /** The app call itself must not rekey the caller's account (hygiene: nothing here needs it). */
  private checkCall(): void {
    assert(Txn.rekeyTo === Global.zeroAddress, 'no rekey')
  }

  private checkPayment(pay: gtxn.PaymentTxn): void {
    assert(pay.receiver === Global.currentApplicationAddress, 'payment must go to the locker')
    assert(pay.sender === Txn.sender, 'payment must come from the caller')
    assert(pay.closeRemainderTo === Global.zeroAddress, 'no close')
    assert(pay.rekeyTo === Global.zeroAddress, 'no rekey')
  }

  private checkUnlockAt(unlockAt: uint64): void {
    const now = Global.latestTimestamp
    assert(unlockAt > now, 'unlock time must be in the future')
    assert(unlockAt <= now + MAX_LOCK_SECONDS, 'unlock time more than 10 years ahead')
  }
}
