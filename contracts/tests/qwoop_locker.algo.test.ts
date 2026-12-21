import { Global, TransactionType, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_LOCK_SECONDS, QwoopLocker } from '../smart_contracts/qwoop_locker/contract.algo'
import { emulatorEvent, selectorHex } from './helpers'

/**
 * Offline tests for QwoopLocker, on the algorand-typescript emulator: every method, every
 * rejection, the events, and a model check over random lock / withdraw / extend sequences.
 * The emulator does not move balances or bind group positions: the harness sets the locker's
 * holding of each ASA itself (what the transfer before a lock and the withdrawal would do), and the
 * real holdings, the MBR and the group attacks are checked on LocalNet
 * (integration/locker*.localnet.test.ts).
 */

const ctx = new TestExecutionContext()
const hexOf = (a: Account): string => Buffer.from((a.bytes as unknown as { asUint8Array(): Uint8Array }).asUint8Array()).toString('hex')
const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())

const NOW = 1_800_000_000n
const DAY = 86_400n
const MAX = n(MAX_LOCK_SECONDS)
const LOCK_BOX_MBR = 2_500n + 400n * (1n + 8n + 64n)
const TOTAL_BOX_MBR = 2_500n + 400n * (1n + 8n + 8n)

const LOCKED = 'Locked(uint64,address,uint64,uint64,uint64)'
const UNLOCKED = 'Unlocked(uint64,address,uint64,uint64)'
const EXTENDED = 'Extended(uint64,address,uint64,uint64)'
const OPTED_IN = 'AssetOptedIn(uint64)'

function closeScope(): void {
  if (ctx.txn.hasActiveGroup) ctx.txn.createScope([]).execute(() => undefined)
}
function rejects(fn: () => unknown, re: RegExp): void {
  expect(fn).toThrow(re)
  closeScope()
}

class Harness {
  readonly l: QwoopLocker
  readonly app: Application
  /** The locker's holding of each ASA, as the chain would have it (the emulator moves no balance). */
  readonly held = new Map<bigint, bigint>()

  constructor() {
    this.l = ctx.contract.create(QwoopLocker)
    this.app = ctx.ledger.getApplicationForContract(this.l)
    this.at(NOW)
  }

  at(t: bigint): void {
    ctx.ledger.patchGlobalData({ latestTimestamp: Uint64(t) })
  }

  get logs(): Uint8Array[] {
    const t = ctx.txn.lastGroup.transactions.find((x) => x.type === TransactionType.ApplicationCall) as unknown as {
      appLogs: { asUint8Array(): Uint8Array }[]
    }
    const isReturn = (l: Uint8Array) => Buffer.from(l.subarray(0, 4)).toString('hex') === '151f7c75'
    return t.appLogs.map((l) => l.asUint8Array()).filter((l) => !isReturn(l))
  }

  get inner(): { kind: string; t: Record<string, unknown> }[] {
    return ctx.txn.lastGroup.itxnGroups.flatMap((g) =>
      g.itxns.map((t) => ({
        kind: t.type === TransactionType.Payment ? 'pay' : t.type === TransactionType.AssetTransfer ? 'axfer' : 'other',
        t: t as unknown as Record<string, unknown>,
      })),
    )
  }

  pay(sender: Account, amount: bigint, extra: Record<string, unknown> = {}) {
    return ctx.any.txn.payment({ sender, receiver: this.app.address, amount: Uint64(amount), ...extra })
  }

  axfer(sender: Account, asset: Asset, amount: bigint, extra: Record<string, unknown> = {}) {
    return ctx.any.txn.assetTransfer({ sender, assetReceiver: this.app.address, xferAsset: asset, assetAmount: Uint64(amount), ...extra })
  }

  /** Sets the locker's holding of `asset` (opting it in, in the emulator's ledger). */
  hold(asset: Asset, amount: bigint): void {
    this.held.set(n(asset.id), amount)
    ctx.ledger.updateAssetHolding(this.app.address, asset, Uint64(amount))
  }

  holding(asset: Asset): bigint {
    return this.held.get(n(asset.id)) ?? 0n
  }

  optIn(who: Account, asset: Asset): void {
    ctx.defaultSender = who
    this.l.optIn(this.pay(who, OPT_IN_COST), asset)
    // the inner 0-amount transfer opts the locker in on chain
    this.hold(asset, 0n)
  }

  /** A lock as the chain runs it: the transfer before the call lands first, and is undone if the call fails. */
  lock(who: Account, asset: Asset, amount: bigint, unlockAt: bigint): bigint {
    ctx.defaultSender = who
    const before = this.holding(asset)
    const opted = this.held.has(n(asset.id))
    if (opted) this.hold(asset, before + amount)
    try {
      return n(this.l.lock(this.axfer(who, asset, amount), this.pay(who, LOCK_BOX_MBR), Uint64(unlockAt)))
    } catch (e) {
      if (opted) this.hold(asset, before)
      throw e
    }
  }

  withdraw(who: Account, id: bigint): void {
    ctx.defaultSender = who
    const rec = this.l.locks(Uint64(id)).exists ? this.record(id) : null
    this.l.withdraw(Uint64(id))
    if (rec !== null) this.hold(ctx.ledger.getAsset(Uint64(rec.asset)), this.held.get(rec.asset)! - rec.amount)
  }

  extend(who: Account, id: bigint, to: bigint): void {
    ctx.defaultSender = who
    this.l.extend(Uint64(id), Uint64(to))
  }

  record(id: bigint) {
    const r = this.l.getLock(Uint64(id))
    return { owner: r.owner, asset: n(r.asset), amount: n(r.amount), unlockAt: n(r.unlockAt), createdAt: n(r.createdAt) }
  }

  total(asset: Asset): bigint {
    return n(this.l.totalLocked(asset))
  }
}

let h: Harness
/** The emulator's Global.assetOptInMinBalance + the total box (100,000 + 9,300 on chain; checked on LocalNet). */
let OPT_IN_COST: bigint
let alice: Account
let bob: Account
let token: Asset

beforeEach(() => {
  h = new Harness()
  OPT_IN_COST = n(Global.assetOptInMinBalance) + TOTAL_BOX_MBR
  alice = ctx.any.account()
  bob = ctx.any.account()
  token = ctx.any.asset({ total: Uint64(10n ** 15n) })
})
afterEach(() => ctx.reset())

describe('QwoopLocker views', () => {
  it('names its version and quotes the exact payments', () => {
    expect(h.l.version()).toBe('qwoop-locker/2')
    expect(n(h.l.lockBoxMbr())).toBe(LOCK_BOX_MBR)
    expect(LOCK_BOX_MBR).toBe(31_700n)
    expect(n(h.l.optInCost())).toBe(OPT_IN_COST)
    expect(OPT_IN_COST).toBe(n(Global.assetOptInMinBalance) + 9_300n)
  })

  it('starts empty', () => {
    expect(n(h.l.lockCount.value)).toBe(0n)
    expect(n(h.l.openLocks.value)).toBe(0n)
    expect(h.total(token)).toBe(0n)
    expect(h.l.isOptedIn(token)).toBe(false)
    rejects(() => h.l.getLock(Uint64(0)), /unknown lock/)
  })

  it('caps locks at 10 years (3,652 days)', () => {
    expect(MAX).toBe(3_652n * DAY)
  })
})

describe('QwoopLocker.optIn', () => {
  it('opts in with a 0-amount inner transfer to itself, fee 0, and opens the total at 0', () => {
    h.optIn(alice, token)
    const inner = h.inner
    const logs = h.logs
    expect(inner).toHaveLength(1)
    expect(inner[0].kind).toBe('axfer')
    expect(inner[0].t.assetReceiver).toEqual(h.app.address)
    expect(n(inner[0].t.assetAmount)).toBe(0n)
    expect(inner[0].t.xferAsset).toEqual(token)
    expect(n(inner[0].t.fee)).toBe(0n)
    expect(h.l.isOptedIn(token)).toBe(true)
    expect(h.total(token)).toBe(0n)
    expect(emulatorEvent(logs[0], { asset: 'u64' })).toEqual({ asset: n(token.id) })
  })

  it('refuses an ASA with a clawback address (finding L1: the issuer could claw back and drain other locks)', () => {
    const claw = ctx.any.asset({ total: Uint64(10n ** 15n), clawback: bob })
    ctx.defaultSender = alice
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST), claw), /asset has a clawback address: refused/)
    expect(h.l.isOptedIn(claw)).toBe(false)
    // the issuer itself as clawback: refused the same
    const own = ctx.any.asset({ total: Uint64(10n ** 15n), clawback: alice })
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST), own), /asset has a clawback address: refused/)
  })

  it('refuses an ASA frozen by default (finding L2: a re-opted-in owner could never withdraw)', () => {
    const frozen = ctx.any.asset({ total: Uint64(10n ** 15n), defaultFrozen: true })
    ctx.defaultSender = alice
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST), frozen), /asset is frozen by default: refused/)
    expect(h.l.isOptedIn(frozen)).toBe(false)
    // frozen by default AND with a clawback: refused too (the clawback check comes first)
    const both = ctx.any.asset({ total: Uint64(10n ** 15n), defaultFrozen: true, clawback: bob })
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST), both), /refused/)
  })

  it('accepts an ASA with only a freeze or a manager address (not frozen by default)', () => {
    const f = ctx.any.asset({ total: Uint64(10n ** 15n), freeze: bob, manager: bob })
    h.optIn(alice, f)
    expect(h.l.isOptedIn(f)).toBe(true)
  })

  it('refuses a second opt-in to the same ASA', () => {
    h.optIn(alice, token)
    rejects(() => h.optIn(bob, token), /already opted in/)
  })

  it('refuses a payment that is not exactly optInCost', () => {
    ctx.defaultSender = alice
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST - 1n), token), /exactly optInCost/)
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST + 1n), token), /exactly optInCost/)
  })

  it('refuses a payment to another receiver, from another sender, with close or rekey', () => {
    ctx.defaultSender = alice
    rejects(() => h.l.optIn(ctx.any.txn.payment({ sender: alice, receiver: bob, amount: Uint64(OPT_IN_COST) }), token), /go to the locker/)
    rejects(() => h.l.optIn(h.pay(bob, OPT_IN_COST), token), /come from the caller/)
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST, { closeRemainderTo: bob }), token), /no close/)
    rejects(() => h.l.optIn(h.pay(alice, OPT_IN_COST, { rekeyTo: bob }), token), /no rekey/)
  })
})

describe('QwoopLocker.lock', () => {
  beforeEach(() => h.optIn(alice, token))

  it('locks, stores the record, counts it and emits Locked', () => {
    const unlockAt = NOW + 30n * DAY
    const id = h.lock(alice, token, 1_000n, unlockAt)
    const logs = h.logs
    expect(h.inner).toHaveLength(0)
    expect(id).toBe(0n)
    expect(h.record(0n)).toEqual({ owner: alice, asset: n(token.id), amount: 1_000n, unlockAt, createdAt: NOW })
    expect(h.total(token)).toBe(1_000n)
    expect(n(h.l.lockCount.value)).toBe(1n)
    expect(n(h.l.openLocks.value)).toBe(1n)
    expect(emulatorEvent(logs[0], { id: 'u64', owner: 'address', asset: 'u64', amount: 'u64', unlockAt: 'u64' })).toEqual({
      id: 0n,
      owner: hexOf(alice),
      asset: n(token.id),
      amount: 1_000n,
      unlockAt,
    })
  })

  it('gives sequential ids and sums the per-asset totals', () => {
    const other = ctx.any.asset({ total: Uint64(10n ** 12n) })
    h.optIn(bob, other)
    expect(h.lock(alice, token, 10n, NOW + 1n)).toBe(0n)
    expect(h.lock(bob, token, 20n, NOW + 2n)).toBe(1n)
    expect(h.lock(bob, other, 7n, NOW + 3n)).toBe(2n)
    expect(h.total(token)).toBe(30n)
    expect(h.total(other)).toBe(7n)
    expect(h.record(1n).owner).toEqual(bob)
  })

  it('accepts the bounds: 1 second ahead and exactly 10 years ahead', () => {
    h.lock(alice, token, 1n, NOW + 1n)
    h.lock(alice, token, 1n, NOW + MAX)
  })

  it('refuses an unlock time now, in the past or beyond 10 years', () => {
    rejects(() => h.lock(alice, token, 1n, NOW), /in the future/)
    rejects(() => h.lock(alice, token, 1n, NOW - 1n), /in the future/)
    rejects(() => h.lock(alice, token, 1n, 0n), /in the future/)
    rejects(() => h.lock(alice, token, 1n, NOW + MAX + 1n), /more than 10 years/)
    rejects(() => h.lock(alice, token, 1n, 2n ** 64n - 1n), /more than 10 years/)
  })

  it('refuses amount 0', () => {
    rejects(() => h.lock(alice, token, 0n, NOW + DAY), /nothing to lock/)
  })

  it('refuses tokens sent to another receiver', () => {
    ctx.defaultSender = alice
    const ax = ctx.any.txn.assetTransfer({ sender: alice, assetReceiver: bob, xferAsset: token, assetAmount: Uint64(5) })
    rejects(() => h.l.lock(ax, h.pay(alice, LOCK_BOX_MBR), Uint64(NOW + DAY)), /tokens must go to the locker/)
  })

  it('refuses tokens from someone other than the caller', () => {
    ctx.defaultSender = alice
    rejects(() => h.l.lock(h.axfer(bob, token, 5n), h.pay(alice, LOCK_BOX_MBR), Uint64(NOW + DAY)), /tokens must come from the caller/)
  })

  it('refuses a clawback transfer, an asset close-to and a rekey on the transfer', () => {
    ctx.defaultSender = alice
    const pay = () => h.pay(alice, LOCK_BOX_MBR)
    rejects(() => h.l.lock(h.axfer(alice, token, 5n, { assetSender: bob }), pay(), Uint64(NOW + DAY)), /no clawback transfer/)
    rejects(() => h.l.lock(h.axfer(alice, token, 5n, { assetCloseTo: bob }), pay(), Uint64(NOW + DAY)), /no close/)
    rejects(() => h.l.lock(h.axfer(alice, token, 5n, { rekeyTo: bob }), pay(), Uint64(NOW + DAY)), /no rekey/)
  })

  it('refuses a payment that is not exactly lockBoxMbr, or misdirected, or with close / rekey', () => {
    ctx.defaultSender = alice
    const ax = () => h.axfer(alice, token, 5n)
    const at = Uint64(NOW + DAY)
    rejects(() => h.l.lock(ax(), h.pay(alice, LOCK_BOX_MBR - 1n), at), /exactly lockBoxMbr/)
    rejects(() => h.l.lock(ax(), h.pay(alice, LOCK_BOX_MBR + 1n), at), /exactly lockBoxMbr/)
    rejects(() => h.l.lock(ax(), h.pay(alice, 0n), at), /exactly lockBoxMbr/)
    rejects(() => h.l.lock(ax(), ctx.any.txn.payment({ sender: alice, receiver: bob, amount: Uint64(LOCK_BOX_MBR) }), at), /go to the locker/)
    rejects(() => h.l.lock(ax(), h.pay(bob, LOCK_BOX_MBR), at), /come from the caller/)
    rejects(() => h.l.lock(ax(), h.pay(alice, LOCK_BOX_MBR, { closeRemainderTo: bob }), at), /no close/)
    rejects(() => h.l.lock(ax(), h.pay(alice, LOCK_BOX_MBR, { rekeyTo: bob }), at), /no rekey/)
  })

  it('refuses a lock the locker\'s holding does not cover (defence in depth: the transfer must have landed)', () => {
    h.lock(alice, token, 1_000n, NOW + DAY)
    ctx.defaultSender = bob
    const at = Uint64(NOW + DAY)
    // the holding holds the 1,000 already locked, not the new 500
    rejects(() => h.l.lock(h.axfer(bob, token, 500n), h.pay(bob, LOCK_BOX_MBR), at), /locker holds less than its locks/)
    // one short of the new total: still refused
    h.hold(token, 1_499n)
    rejects(() => h.l.lock(h.axfer(bob, token, 500n), h.pay(bob, LOCK_BOX_MBR), at), /locker holds less than its locks/)
    // exactly the new total, or more (stray tokens sent outside lock): accepted
    h.hold(token, 1_500n)
    h.l.lock(h.axfer(bob, token, 500n), h.pay(bob, LOCK_BOX_MBR), at)
    h.hold(token, 9_999n)
    h.l.lock(h.axfer(bob, token, 500n), h.pay(bob, LOCK_BOX_MBR), at)
    expect(h.total(token)).toBe(2_000n)
  })

  it('refuses an ASA the locker was never opted into', () => {
    const stranger = ctx.any.asset({ total: Uint64(1_000) })
    rejects(() => h.lock(alice, stranger, 5n, NOW + DAY), /asset not opted in/)
  })

  it('changes nothing when it fails', () => {
    h.lock(alice, token, 5n, NOW + DAY)
    rejects(() => h.lock(alice, token, 0n, NOW + DAY), /nothing to lock/)
    expect(n(h.l.lockCount.value)).toBe(1n)
    expect(h.total(token)).toBe(5n)
  })
})

describe('QwoopLocker.withdraw', () => {
  const unlockAt = NOW + 7n * DAY
  beforeEach(() => {
    h.optIn(alice, token)
    h.lock(alice, token, 1_234n, unlockAt)
  })

  it('pays the whole amount and the box MBR back to the owner, deletes the record, emits Unlocked', () => {
    h.at(unlockAt)
    h.withdraw(alice, 0n)
    const inner = h.inner
    const logs = h.logs
    expect(inner.map((x) => x.kind)).toEqual(['axfer', 'pay'])
    expect(inner[0].t.assetReceiver).toEqual(alice)
    expect(n(inner[0].t.assetAmount)).toBe(1_234n)
    expect(inner[0].t.xferAsset).toEqual(token)
    expect(inner[0].t.assetCloseTo).toEqual(Global.zeroAddress)
    expect(inner[1].t.receiver).toEqual(alice)
    expect(n(inner[1].t.amount)).toBe(LOCK_BOX_MBR)
    expect(inner[1].t.closeRemainderTo).toEqual(Global.zeroAddress)
    for (const x of inner) expect(n(x.t.fee)).toBe(0n)
    expect(emulatorEvent(logs[0], { id: 'u64', owner: 'address', asset: 'u64', amount: 'u64' })).toEqual({
      id: 0n,
      owner: hexOf(alice),
      asset: n(token.id),
      amount: 1_234n,
    })
    rejects(() => h.l.getLock(Uint64(0)), /unknown lock/)
    expect(h.total(token)).toBe(0n)
    expect(n(h.l.openLocks.value)).toBe(0n)
    expect(n(h.l.lockCount.value)).toBe(1n)
    // the opt-in stays: the ASA can be locked again without a second opt-in
    expect(h.l.isOptedIn(token)).toBe(true)
  })

  it('refuses before unlockAt, even one second before', () => {
    rejects(() => h.withdraw(alice, 0n), /still locked/)
    h.at(unlockAt - 1n)
    rejects(() => h.withdraw(alice, 0n), /still locked/)
  })

  it('refuses anyone but the owner, also after unlockAt', () => {
    h.at(unlockAt + 1_000n)
    rejects(() => h.withdraw(bob, 0n), /only the owner/)
    rejects(() => h.withdraw(h.app.address, 0n), /only the owner/)
  })

  it('refuses a second withdrawal and an unknown id', () => {
    h.at(unlockAt)
    h.withdraw(alice, 0n)
    rejects(() => h.withdraw(alice, 0n), /unknown lock/)
    rejects(() => h.withdraw(alice, 1n), /unknown lock/)
  })

  it('leaves the other locks alone', () => {
    h.lock(bob, token, 66n, unlockAt)
    h.lock(alice, token, 77n, unlockAt + DAY)
    h.at(unlockAt)
    h.withdraw(alice, 0n)
    expect(h.total(token)).toBe(143n)
    expect(h.record(1n)).toEqual({ owner: bob, asset: n(token.id), amount: 66n, unlockAt, createdAt: NOW })
    expect(h.record(2n).amount).toBe(77n)
    rejects(() => h.withdraw(alice, 2n), /still locked/)
  })
})

describe('QwoopLocker.extend', () => {
  const unlockAt = NOW + 7n * DAY
  beforeEach(() => {
    h.optIn(alice, token)
    h.lock(alice, token, 500n, unlockAt)
  })

  it('moves unlockAt later and emits Extended', () => {
    h.extend(alice, 0n, unlockAt + DAY)
    const logs = h.logs
    expect(h.record(0n).unlockAt).toBe(unlockAt + DAY)
    expect(h.record(0n).amount).toBe(500n)
    expect(h.record(0n).createdAt).toBe(NOW)
    expect(emulatorEvent(logs[0], { id: 'u64', owner: 'address', previousUnlockAt: 'u64', unlockAt: 'u64' })).toEqual({
      id: 0n,
      owner: hexOf(alice),
      previousUnlockAt: unlockAt,
      unlockAt: unlockAt + DAY,
    })
    // the old date no longer opens it
    h.at(unlockAt)
    rejects(() => h.withdraw(alice, 0n), /still locked/)
    h.at(unlockAt + DAY)
    h.withdraw(alice, 0n)
  })

  it('refuses the same or an earlier time', () => {
    rejects(() => h.extend(alice, 0n, unlockAt), /only later/)
    rejects(() => h.extend(alice, 0n, unlockAt - 1n), /only later/)
    rejects(() => h.extend(alice, 0n, 0n), /only later/)
  })

  it('caps the new time at 10 years from now, not from the lock', () => {
    h.extend(alice, 0n, NOW + MAX)
    rejects(() => h.extend(alice, 0n, NOW + MAX + 1n), /more than 10 years/)
    h.at(NOW + 100n * DAY)
    h.extend(alice, 0n, NOW + 100n * DAY + MAX)
  })

  it('re-locks an unlocked lock only into the future', () => {
    h.at(unlockAt + 10n)
    rejects(() => h.extend(alice, 0n, unlockAt + 5n), /in the future/)
    h.extend(alice, 0n, unlockAt + DAY)
    rejects(() => h.withdraw(alice, 0n), /still locked/)
  })

  it('refuses anyone but the owner, and unknown ids', () => {
    rejects(() => h.extend(bob, 0n, unlockAt + DAY), /only the owner/)
    rejects(() => h.extend(alice, 9n, unlockAt + DAY), /unknown lock/)
    expect(h.record(0n).unlockAt).toBe(unlockAt)
  })
})

describe('QwoopLocker: an app call that rekeys the caller', () => {
  const unlockAt = NOW + 7n * DAY
  /** Runs `fn` as the app call of `sender`, with RekeyTo set on that call. */
  const rekeying = (sender: Account, fn: () => unknown, before: unknown[] = []) =>
    ctx.txn
      .createScope([...(before as never[]), ctx.any.txn.applicationCall({ appId: h.app, sender, rekeyTo: bob })], before.length)
      .execute(fn)

  it('is refused on every method that changes state: optIn, lock, withdraw, extend', () => {
    const p = h.pay(alice, OPT_IN_COST)
    rejects(() => rekeying(alice, () => h.l.optIn(p, token), [p]), /no rekey/)
    h.optIn(alice, token)
    h.lock(alice, token, 10n, unlockAt)
    h.hold(token, 20n)
    const ax = h.axfer(alice, token, 10n)
    const bp = h.pay(alice, LOCK_BOX_MBR)
    rejects(() => rekeying(alice, () => h.l.lock(ax, bp, Uint64(unlockAt)), [ax, bp]), /no rekey/)
    rejects(() => rekeying(alice, () => h.l.extend(Uint64(0), Uint64(unlockAt + DAY))), /no rekey/)
    h.at(unlockAt)
    rejects(() => rekeying(alice, () => h.l.withdraw(Uint64(0))), /no rekey/)
    expect(n(h.l.lockCount.value)).toBe(1n)
    expect(h.record(0n).unlockAt).toBe(unlockAt)
  })
})

describe('QwoopLocker code', () => {
  const teal = readFileSync(new URL('../smart_contracts/artifacts/qwoop_locker/QwoopLocker.approval.teal', import.meta.url), 'utf8')
  const arc56 = JSON.parse(readFileSync(new URL('../smart_contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json', import.meta.url), 'utf8'))

  it('allows only NoOp calls and a bare create: no update, no delete, no opt-in, no close-out', () => {
    expect(arc56.bareActions).toEqual({ create: ['NoOp'], call: [] })
    for (const m of arc56.methods) {
      expect(m.actions.create).toEqual([])
      expect(m.actions.call).toEqual(['NoOp'])
    }
    // every route checks OnCompletion == NoOp: UpdateApplication / DeleteApplication fall to err
    expect(teal).not.toMatch(/UpdateApplication|DeleteApplication/)
  })

  it('only ever sends: the opt-in transfer, and the withdrawal transfer + refund payment', () => {
    // the line before each `itxn_field TypeEnum` pushes the type: 4 = axfer, 1 = pay
    const lines = teal.split(/\r?\n/).map((l) => l.trim())
    const types = lines.flatMap((l, i) => (l === 'itxn_field TypeEnum' ? [lines[i - 1].replace(/^.*\/\/ /, '')] : []))
    expect(types).toEqual(['4', '4', '1'])
    // and sets no field but these: no close-to, no rekey, no clawback sender, no app call fields
    const fields = new Set(lines.filter((l) => l.startsWith('itxn_field ')).map((l) => l.split(' ')[1]))
    expect([...fields].sort()).toEqual(['Amount', 'AssetAmount', 'AssetReceiver', 'Fee', 'Receiver', 'TypeEnum', 'XferAsset'])
    expect(lines.filter((l) => l === 'itxn_submit')).toHaveLength(2)
  })

  it('declares the events the indexer reads', () => {
    const events = (arc56.events as { name: string; args: { type: string; name: string }[] }[]).map(
      (e) => `${e.name}(${e.args.map((a) => a.type).join(',')})`,
    )
    expect(events.sort()).toEqual([LOCKED, UNLOCKED, EXTENDED, OPTED_IN].sort())
    // the TEAL logs the selectors computed from those signatures
    for (const sig of [LOCKED, UNLOCKED, EXTENDED, OPTED_IN]) expect(teal).toContain(`0x${selectorHex(sig)}`)
  })
})

describe('QwoopLocker model check', () => {
  it('keeps every record and every per-asset total equal to a plain model, over random sequences', () => {
    type Op =
      | { k: 'lock'; who: number; asset: number; amount: bigint; ahead: bigint }
      | { k: 'withdraw'; who: number; pick: number }
      | { k: 'extend'; who: number; pick: number; more: bigint }
      | { k: 'time'; dt: bigint }
    const op: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ k: fc.constant('lock' as const), who: fc.nat(2), asset: fc.nat(2), amount: fc.bigInt(0n, 10n ** 12n), ahead: fc.bigInt(-5n, MAX + 5n) }),
      fc.record({ k: fc.constant('withdraw' as const), who: fc.nat(2), pick: fc.nat(40) }),
      fc.record({ k: fc.constant('extend' as const), who: fc.nat(2), pick: fc.nat(40), more: fc.bigInt(-DAY, MAX) }),
      fc.record({ k: fc.constant('time' as const), dt: fc.bigInt(0n, 400n * DAY) }),
    )
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 40 }), (ops) => {
        ctx.reset()
        const hh = new Harness()
        OPT_IN_COST = n(Global.assetOptInMinBalance) + TOTAL_BOX_MBR
        const people = [ctx.any.account(), ctx.any.account(), ctx.any.account()]
        const assets = [0, 1, 2].map(() => ctx.any.asset({ total: Uint64(10n ** 15n) }))
        for (const a of assets) hh.optIn(people[0], a)
        let now = NOW
        let next = 0n
        const model = new Map<bigint, { who: number; asset: number; amount: bigint; unlockAt: bigint }>()
        const tryCall = (fn: () => void): boolean => {
          try {
            fn()
            return true
          } catch {
            closeScope()
            return false
          }
        }
        for (const o of ops) {
          if (o.k === 'time') {
            now += o.dt
            hh.at(now)
          } else if (o.k === 'lock') {
            const unlockAt = now + o.ahead
            const ok = o.amount > 0n && unlockAt > now && unlockAt <= now + MAX
            const done = tryCall(() => {
              expect(hh.lock(people[o.who], assets[o.asset], o.amount, unlockAt)).toBe(next)
            })
            expect(done).toBe(ok)
            if (ok) model.set(next++, { who: o.who, asset: o.asset, amount: o.amount, unlockAt })
          } else {
            const id = BigInt(o.pick) % (next + 2n)
            const m = model.get(id)
            if (o.k === 'withdraw') {
              const ok = m !== undefined && m.who === o.who && now >= m.unlockAt
              expect(tryCall(() => hh.withdraw(people[o.who], id))).toBe(ok)
              if (ok) model.delete(id)
            } else {
              const to = (m?.unlockAt ?? now) + o.more
              const ok = m !== undefined && m.who === o.who && to > m.unlockAt && to > now && to <= now + MAX
              expect(tryCall(() => hh.extend(people[o.who], id, to))).toBe(ok)
              if (ok) m!.unlockAt = to
            }
          }
          // invariants after every step
          for (let a = 0; a < 3; a++) {
            const sum = [...model.values()].filter((m) => m.asset === a).reduce((s, m) => s + m.amount, 0n)
            expect(hh.total(assets[a])).toBe(sum)
          }
          expect(n(hh.l.lockCount.value)).toBe(next)
          expect(n(hh.l.openLocks.value)).toBe(BigInt(model.size))
          for (const [id, m] of model) {
            const r = hh.record(id)
            expect(r.owner).toEqual(people[m.who])
            expect(r.asset).toBe(n(assets[m.asset].id))
            expect(r.amount).toBe(m.amount)
            expect(r.unlockAt).toBe(m.unlockAt)
          }
        }
      }),
      { numRuns: 150 },
    )
  })
})
