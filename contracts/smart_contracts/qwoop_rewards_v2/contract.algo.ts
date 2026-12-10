import { Account, BigUint, BoxMap, Bytes, Contract, Global, GlobalState, OpUpFeeSource, Txn, abimethod, assert, emit, ensureBudget, itxn, op, readonly } from '@algorandfoundation/algorand-typescript'
import type { bytes, uint64 } from '@algorandfoundation/algorand-typescript'

/**
 * QwoopRewardsV2 (`qwoop-rewards/2`): QwoopRewards 1 with one fix (GHSA-xpm4-f2c5-h5pg, reported by
 * oxhulk): the share over the traders' cap (`toBuyback`) waits with its root. Version 1 paid it in
 * postRoot, before the challenge time, and cancelRoot could not bring it back; here it is paid when
 * the root goes live, and a cancelled root takes it with it. Until then it counts as owed.
 *
 * QwoopRewards: the traders' cashback, paid only out of what the factory's ALGO earned online.
 * The factory's sweepSurplus sends its surplus (block rewards, stray ALGO) here; nothing else
 * funds it, and nothing here can reach the factory, the curves or any fee.
 *
 * Every week the poster (the keeper's account) publishes a Merkle root over (address, total earned
 * so far), with the cumulative total it allocates and the hash of the published list, and sends
 * what is over the traders' cap to the buyback when the root goes live. A root goes live CHALLENGE_SECONDS after it was
 * posted: until then anyone can rebuild the list from public data, and the guardian (or the
 * poster) can cancel it. The guardian can also retire the poster for good (a lost or leaked
 * poster key): from then on no root can be posted, and once the last live root is STALE_SECONDS
 * old, flush sends what is not owed to the buyback. The guardian never moves funds and never posts.
 *
 * - A root can never allocate more than this app holds and does not already owe.
 * - Claims never add up to more than the live root's total, even if its leaves do (a wrong list):
 *   what is owed is never negative, so a bad root cannot lock the app.
 * - A claim pays (total earned − already claimed) to the address in the leaf, whoever sends it.
 *   The first claim of an address keeps one box (its claimed total); the box's minimum balance is
 *   taken out of that first payout, so the app never pays for it.
 * - If no root goes live for STALE_SECONDS, anyone can send what is not owed to the buyback, so
 *   nothing is stranded when the poster stops.
 * No update, no delete, no admin.
 *
 * Leaf: sha256(0x00 || address || uint64 total). Node: sha256(0x01 || lower || higher), the two
 * children ordered as 256-bit numbers, so a proof is just the sibling hashes, bottom up.
 */

/** A posted root waits this long before claims against it open (48 hours). */
const CHALLENGE_SECONDS: uint64 = 172_800
/** With no live root for this long (30 days), what is not owed can go to the buyback. */
const STALE_SECONDS: uint64 = 2_592_000
/** At most 2^24 leaves. */
const MAX_PROOF_NODES: uint64 = 24
/** Opcode budget of a claim: a fixed part and a part per proof node, with headroom (counted from the TEAL). */
const CLAIM_BASE_BUDGET: uint64 = 300
const CLAIM_NODE_BUDGET: uint64 = 70
/** Box: prefix 'c' + 32-byte address, value uint64. */
const CLAIM_BOX_MBR: uint64 = 2_500 + 400 * (1 + 32 + 8)

type BuybackPaid = { epoch: uint64; amount: uint64 }
type RootPosted = { epoch: uint64; root: bytes; total: uint64; toBuyback: uint64; dataHash: bytes; liveAt: uint64 }
type RootCancelled = { epoch: uint64; by: Account }
type RootLive = { epoch: uint64; root: bytes; total: uint64 }
type Claimed = { account: Account; amount: uint64; total: uint64 }
type Flushed = { amount: uint64 }
type PosterSet = { poster: Account }
type GuardianSet = { guardian: Account }

export class QwoopRewardsV2 extends Contract {
  /** Where the share over the traders' cap goes (QwoopBuyback's address). Fixed at creation. */
  buyback = GlobalState<Account>({ key: 'bb' })
  /** Posts roots; can hand the role on. The zero address once the guardian retired it (for good). */
  poster = GlobalState<Account>({ key: 'ps' })
  /** Can cancel a root that is not live yet, retire the poster, hand the role on. Nothing else. */
  guardian = GlobalState<Account>({ key: 'gd' })

  epoch = GlobalState<uint64>({ key: 'e', initialValue: 0 })
  liveRoot = GlobalState<bytes>({ key: 'lr' })
  /** Cumulative ALGO allocated by the live root. */
  liveTotal = GlobalState<uint64>({ key: 'lt', initialValue: 0 })
  /** When the live root went live (or the app was created). */
  liveSince = GlobalState<uint64>({ key: 'ls', initialValue: 0 })
  pendingRoot = GlobalState<bytes>({ key: 'pr' })
  pendingTotal = GlobalState<uint64>({ key: 'pt', initialValue: 0 })
  /** The waiting root's share for the buyback, paid when it goes live (0 when nothing waits). */
  pendingToBuyback = GlobalState<uint64>({ key: 'pb', initialValue: 0 })
  /** 0 when nothing is pending. */
  pendingAt = GlobalState<uint64>({ key: 'pa', initialValue: 0 })
  /** Cumulative ALGO paid to traders. */
  claimedTotal = GlobalState<uint64>({ key: 'ct', initialValue: 0 })
  /** Cumulative ALGO sent to the buyback. */
  toBuybackTotal = GlobalState<uint64>({ key: 'bt', initialValue: 0 })

  /** key: address; value: what it has claimed in total. */
  claimed = BoxMap<Account, uint64>({ keyPrefix: 'c' })

  @abimethod({ onCreate: 'require' })
  createApplication(buyback: Account, poster: Account, guardian: Account): void {
    assert(buyback !== Global.zeroAddress && poster !== Global.zeroAddress && guardian !== Global.zeroAddress, 'accounts required')
    this.buyback.value = buyback
    this.poster.value = poster
    this.guardian.value = guardian
    this.liveRoot.value = op.bzero(32)
    this.pendingRoot.value = op.bzero(32)
    this.liveSince.value = Global.latestTimestamp
  }

  // ------------------------------------------------------------ views

  /** ALGO here that no root has allocated yet (what the next root can hand out). */
  @readonly
  unallocated(): uint64 {
    return this.unallocatedNow()
  }

  /** Contract name and version, for indexers and wallets. */
  @readonly
  version(): string {
    return 'qwoop-rewards/2'
  }

  /** What an address has claimed so far. */
  @readonly
  claimedBy(account: Account): uint64 {
    return this.claimed(account).exists ? this.claimed(account).value : 0
  }

  // ------------------------------------------------------------ poster and guardian

  /**
   * The poster only: the next root. `total` is the cumulative allocation (never below the live
   * one), `toBuyback` goes to the buyback when the root goes live (the share over the traders' cap), `dataHash` is the
   * sha256 of the published list. One root waits at a time.
   */
  postRoot(root: bytes, total: uint64, toBuyback: uint64, dataHash: bytes): void {
    this.promote()
    assert(this.poster.value !== Global.zeroAddress, 'poster retired')
    assert(Txn.sender === this.poster.value, 'only the poster')
    assert(root.length === 32 && dataHash.length === 32, 'hashes are 32 bytes')
    assert(this.pendingAt.value === 0, 'a root is already waiting')
    assert(total >= this.liveTotal.value, 'total below the live total')
    const fresh: uint64 = total - this.liveTotal.value
    assert(fresh + toBuyback <= this.unallocatedNow(), 'more than this app holds')
    this.epoch.value += 1
    this.pendingRoot.value = root
    this.pendingTotal.value = total
    this.pendingToBuyback.value = toBuyback
    this.pendingAt.value = Global.latestTimestamp
    emit<RootPosted>({
      epoch: this.epoch.value,
      root: root,
      total: total,
      toBuyback: toBuyback,
      dataHash: dataHash,
      liveAt: Global.latestTimestamp + CHALLENGE_SECONDS,
    })
    this.checkSolvent()
  }

  /** The guardian or the poster: drops the root that is waiting. Moves nothing. */
  cancelRoot(): void {
    this.promote()
    assert(Txn.sender === this.guardian.value || Txn.sender === this.poster.value, 'only the guardian or the poster')
    assert(this.pendingAt.value !== 0, 'no root waiting')
    this.clearPending()
    emit<RootCancelled>({ epoch: this.epoch.value, by: Txn.sender })
  }

  /** Anyone: makes a waiting root live once its challenge time is over (claims do it too). */
  activate(): void {
    assert(this.pendingAt.value !== 0 && Global.latestTimestamp >= this.pendingAt.value + CHALLENGE_SECONDS, 'nothing to activate')
    this.promote()
  }

  /** The poster only: hands the role to another account. */
  setPoster(next: Account): void {
    assert(Txn.sender === this.poster.value, 'only the poster')
    assert(next !== Global.zeroAddress, 'account required')
    this.poster.value = next
    emit<PosterSet>({ poster: next })
  }

  /**
   * The guardian only: retires the poster for good (the zero address; no method can set it again).
   * After this no root can be posted; a root already waiting still goes live unless cancelled, and
   * flush works once the last live root is STALE_SECONDS old. Moves nothing.
   */
  retirePoster(): void {
    assert(Txn.sender === this.guardian.value, 'only the guardian')
    assert(this.poster.value !== Global.zeroAddress, 'poster already retired')
    this.poster.value = Global.zeroAddress
    emit<PosterSet>({ poster: Global.zeroAddress })
  }

  /** The guardian only: hands the role to another account. */
  setGuardian(next: Account): void {
    assert(Txn.sender === this.guardian.value, 'only the guardian')
    assert(next !== Global.zeroAddress, 'account required')
    this.guardian.value = next
    emit<GuardianSet>({ guardian: next })
  }

  // ------------------------------------------------------------ anyone

  /**
   * Pays `account` what the live root says it earned, minus what it already claimed. `proof` is
   * the sibling hashes, 32 bytes each, from the leaf up. Anyone may send it; the ALGO goes only to
   * `account`. On the first claim the claim box's minimum balance comes out of the payout.
   */
  claim(account: Account, total: uint64, proof: bytes): uint64 {
    this.promote()
    assert(proof.length % 32 === 0 && proof.length / 32 <= MAX_PROOF_NODES, 'bad proof length')
    // ~56 ops per proof node and ~220 for the rest: past ~8 nodes (256 leaves) one call's 700 is not
    // enough, so top it up with op-up calls paid from the group's fee (the API counts them)
    ensureBudget(CLAIM_BASE_BUDGET + CLAIM_NODE_BUDGET * (proof.length / 32), OpUpFeeSource.GroupCredit)
    let node = op.sha256(Bytes.fromHex('00').concat(account.bytes).concat(op.itob(total)))
    for (let i: uint64 = 0; i < proof.length; i += 32) {
      const sibling = op.extract(proof, i, 32)
      node =
        BigUint(node) < BigUint(sibling)
          ? op.sha256(Bytes.fromHex('01').concat(node).concat(sibling))
          : op.sha256(Bytes.fromHex('01').concat(sibling).concat(node))
    }
    assert(node === this.liveRoot.value, 'not in the live root')
    const box = this.claimed(account)
    const first = !box.exists
    const before: uint64 = first ? 0 : box.value
    assert(total > before, 'nothing to claim')
    const amount: uint64 = total - before
    const mbr: uint64 = first ? CLAIM_BOX_MBR : 0
    assert(amount > mbr, 'first claim must cover the claim box')
    box.value = total
    this.claimedTotal.value += amount
    // a root whose leaves add up to more than its total cannot pay out more than that total
    assert(this.claimedTotal.value <= this.liveTotal.value, 'claims above the live total')
    itxn.payment({ receiver: account, amount: amount - mbr, fee: 0 }).submit()
    emit<Claimed>({ account: account, amount: amount, total: total })
    this.checkSolvent()
    return amount - mbr
  }

  /** Anyone, after STALE_SECONDS with no new live root: sends what nobody is owed to the buyback. */
  flush(): uint64 {
    this.promote()
    assert(this.pendingAt.value === 0, 'a root is waiting')
    assert(Global.latestTimestamp >= this.liveSince.value + STALE_SECONDS, 'roots are still coming')
    const amount = this.unallocatedNow()
    assert(amount > 0, 'nothing to flush')
    itxn.payment({ receiver: this.buyback.value, amount: amount, fee: 0 }).submit()
    this.toBuybackTotal.value += amount
    emit<Flushed>({ amount: amount })
    this.checkSolvent()
    return amount
  }

  // ------------------------------------------------------------ internals

  /** The waiting root goes live once its challenge time is over. */
  private promote(): void {
    if (this.pendingAt.value !== 0 && Global.latestTimestamp >= this.pendingAt.value + CHALLENGE_SECONDS) {
      this.liveRoot.value = this.pendingRoot.value
      this.liveTotal.value = this.pendingTotal.value
      this.liveSince.value = Global.latestTimestamp
      const toBuyback = this.pendingToBuyback.value
      this.clearPending()
      if (toBuyback > 0) {
        itxn.payment({ receiver: this.buyback.value, amount: toBuyback, fee: 0 }).submit()
        this.toBuybackTotal.value += toBuyback
        emit<BuybackPaid>({ epoch: this.epoch.value, amount: toBuyback })
      }
      emit<RootLive>({ epoch: this.epoch.value, root: this.liveRoot.value, total: this.liveTotal.value })
    }
  }

  private clearPending(): void {
    this.pendingRoot.value = op.bzero(32)
    this.pendingTotal.value = 0
    this.pendingToBuyback.value = 0
    this.pendingAt.value = 0
  }

  /**
   * What roots have promised and is not claimed yet (a waiting root counts: it may go live).
   * Saturating: claims never pass the live total, but this must never fail even if they did.
   */
  private committed(): uint64 {
    const top: uint64 = this.pendingAt.value !== 0 ? this.pendingTotal.value : this.liveTotal.value
    const owed: uint64 = top > this.claimedTotal.value ? top - this.claimedTotal.value : 0
    // the waiting root's buyback share is promised too (0 when nothing waits)
    return owed + this.pendingToBuyback.value
  }

  private unallocatedNow(): uint64 {
    const free = this.free()
    const owed = this.committed()
    return free > owed ? free - owed : 0
  }

  private free(): uint64 {
    const self = Global.currentApplicationAddress
    return self.balance > self.minBalance ? self.balance - self.minBalance : 0
  }

  /** Never less ALGO above the minimum balance than roots have promised. */
  private checkSolvent(): void {
    assert(this.free() >= this.committed(), 'insolvent')
  }
}
