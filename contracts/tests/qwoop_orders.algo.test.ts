import { Global, TransactionType, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tinymanPoolAddress } from '../smart_contracts/lib/tinyman.algo'
import { EXEC_DEPOSIT, FEE_BPS, MAX_ORDER_SECONDS, MIN_ORDER_ALGO, QwoopOrders, feeOf, sellPoolMin } from '../smart_contracts/qwoop_orders/contract.algo'
import { emulatorEvent } from './helpers'

/**
 * Offline tests for QwoopOrders: the fee and limit math over random amounts (fast-check), the
 * constants Lucian decided (Dec 15), the version, and v2's optIn (paid exactly by its caller, Dec 16,
 * review notes of 16 Dec O1, O2) with the no-rekey hygiene. Fills, cancels, expiries, the
 * drain attack that v2 closes and the group attacks run on LocalNet against Tinyman v2
 * (integration/orders.localnet.test.ts).
 */

const ctx = new TestExecutionContext()
const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())
const MAX_U64 = 2n ** 64n - 1n

afterEach(() => ctx.reset())

describe('QwoopOrders math', () => {
  it('keeps the constants decided on Dec 15', () => {
    expect(n(FEE_BPS)).toBe(100n)
    expect(n(MAX_ORDER_SECONDS)).toBe(30n * 86_400n)
    expect(n(EXEC_DEPOSIT)).toBe(10_000n)
    expect(n(MIN_ORDER_ALGO)).toBe(1_000_000n)
  })

  it('the fee is 1% rounded down, never more than the amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 60n }), (a) => {
        const fee = n(feeOf(Uint64(a)))
        expect(fee).toBe((a * 100n) / 10_000n)
        expect(fee).toBeLessThanOrEqual(a)
      }),
      { numRuns: 2_000 },
    )
  })

  it('a sell that gets at least sellPoolMin from the pool leaves the owner at least minOut after the fee', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1_000_000n, max: 2n ** 56n }), fc.bigInt({ min: 0n, max: 2n ** 40n }), (minOut, extra) => {
        const poolMin = n(sellPoolMin(Uint64(minOut)))
        // at the bound and anywhere above it
        for (const x of [poolMin, poolMin + extra]) {
          if (x > MAX_U64) continue
          const owner = x - n(feeOf(Uint64(x)))
          expect(owner).toBeGreaterThanOrEqual(minOut)
        }
        // and it is the smallest such output: one unit less can leave the owner short
        const below = poolMin - 1n
        expect(below - (below * 100n) / 10_000n).toBeLessThanOrEqual(minOut)
      }),
      { numRuns: 2_000 },
    )
  })

  it('sellPoolMin never overflows for any sell the contract accepts', () => {
    // the largest ALGO amount that can exist (10 billion ALGO in microALGO) is far below 2^64 × 0.99
    const big = 10n ** 16n
    expect(n(sellPoolMin(Uint64(big)))).toBe((big * 10_000n + 9_899n) / 9_900n)
  })
})

describe('QwoopOrders', () => {
  it('reports its version', () => {
    const c = ctx.contract.create(QwoopOrders)
    expect(c.version()).toBe('qwoop-orders/2')
  })

  it('has no reserve any more: nothing spends ALGO that is not an order\'s', () => {
    const c = ctx.contract.create(QwoopOrders)
    expect('reserve' in c).toBe(false)
  })
})

function closeScope(): void {
  if (ctx.txn.hasActiveGroup) ctx.txn.createScope([]).execute(() => undefined)
}
function rejects(fn: () => unknown, re: RegExp): void {
  expect(fn).toThrow(re)
  closeScope()
}

describe('QwoopOrders.optIn (v2: paid exactly by the caller)', () => {
  let c: QwoopOrders
  let app: Application
  let tinyman: Application
  let token: Asset
  let alice: Account
  let bob: Account
  let COST: bigint

  /** The token's Tinyman v2 pool, opted in to Tinyman with these reserves (the contract computes its address itself). */
  function pool(asset: Asset, reserveAsset: bigint, reserveAlgo: bigint): Account {
    const p = ctx.any.account({ address: tinymanPoolAddress(tinyman.id, asset.id).bytes as never, optedApplications: [tinyman] })
    ctx.ledger.setLocalState(tinyman, p, 'asset_1_reserves', Uint64(reserveAsset))
    ctx.ledger.setLocalState(tinyman, p, 'asset_2_reserves', Uint64(reserveAlgo))
    return p
  }
  const pay = (sender: Account, amount: bigint, extra: Record<string, unknown> = {}) =>
    ctx.any.txn.payment({ sender, receiver: app.address, amount: Uint64(amount), ...extra })
  const inner = () =>
    ctx.txn.lastGroup.itxnGroups.flatMap((g) => g.itxns.map((t) => ({ type: t.type, t: t as unknown as Record<string, unknown> })))
  const logs = () => {
    const t = ctx.txn.lastGroup.transactions.find((x) => x.type === TransactionType.ApplicationCall) as unknown as { appLogs: { asUint8Array(): Uint8Array }[] }
    return t.appLogs.map((l) => l.asUint8Array()).filter((l) => Buffer.from(l.subarray(0, 4)).toString('hex') !== '151f7c75')
  }

  beforeEach(() => {
    c = ctx.contract.create(QwoopOrders)
    tinyman = ctx.any.application()
    c.createApplication(tinyman, ctx.any.account())
    app = ctx.ledger.getApplicationForContract(c)
    token = ctx.any.asset({ total: Uint64(10n ** 15n) })
    alice = ctx.any.account()
    bob = ctx.any.account()
    COST = n(Global.assetOptInMinBalance)
    pool(token, 10n ** 12n, 10n ** 10n)
    ctx.defaultSender = alice
  })

  it('quotes the exact payment: the minimum balance of one holding (the emulator has its own number; 100,000 on chain, checked on LocalNet)', () => {
    expect(n(c.optInCost())).toBe(COST)
    expect(COST).toBeGreaterThan(0n)
  })

  it('opts in on exactly optInCost, with a 0-amount inner transfer to itself, fee 0, and emits AssetOptedIn', () => {
    c.optIn(pay(alice, COST), token)
    const i = inner()
    expect(i).toHaveLength(1)
    expect(i[0]!.type).toBe(TransactionType.AssetTransfer)
    expect(i[0]!.t.assetReceiver).toEqual(app.address)
    expect(n(i[0]!.t.assetAmount)).toBe(0n)
    expect(i[0]!.t.xferAsset).toEqual(token)
    expect(n(i[0]!.t.fee)).toBe(0n)
    expect(emulatorEvent(logs()[0]!, { asset: 'u64' })).toEqual({ asset: n(token.id) })
  })

  it('refuses any other amount: less, more, nothing (the v1 drain: an opt-in the app paid for)', () => {
    rejects(() => c.optIn(pay(alice, COST - 1n), token), /exactly optInCost/)
    rejects(() => c.optIn(pay(alice, COST + 1n), token), /exactly optInCost/)
    rejects(() => c.optIn(pay(alice, 0n), token), /exactly optInCost/)
  })

  it('refuses a payment to another receiver, from another sender, with close or rekey', () => {
    rejects(() => c.optIn(ctx.any.txn.payment({ sender: alice, receiver: bob, amount: Uint64(COST) }), token), /must go to the app/)
    rejects(() => c.optIn(pay(bob, COST), token), /come from the caller/)
    rejects(() => c.optIn(pay(alice, COST, { closeRemainderTo: bob }), token), /no close/)
    rejects(() => c.optIn(pay(alice, COST, { rekeyTo: bob }), token), /no rekey/)
  })

  it('refuses an asset whose Tinyman v2 pool is empty (an asset with no pool at all: on LocalNet, the emulator cannot read missing local state)', () => {
    const drained = ctx.any.asset()
    pool(drained, 0n, 10n ** 10n)
    rejects(() => c.optIn(pay(alice, COST), drained), /no live Tinyman pool/)
    const noAlgo = ctx.any.asset()
    pool(noAlgo, 10n ** 12n, 0n)
    rejects(() => c.optIn(pay(alice, COST), noAlgo), /no live Tinyman pool/)
  })

  it('refuses an asset it already holds: the payment would be a gift', () => {
    ctx.ledger.updateAssetHolding(app.address, token, Uint64(0))
    expect(c.isOptedIn(token)).toBe(true)
    rejects(() => c.optIn(pay(alice, COST), token), /already opted in/)
  })

  it('refuses an app call that rekeys its sender (cancel, expire, fill, optIn alike)', () => {
    const rekeyed = (fn: () => unknown) => () =>
      ctx.txn.createScope([ctx.any.txn.applicationCall({ appId: app, sender: alice, rekeyTo: bob })]).execute(fn)
    rejects(rekeyed(() => c.cancel(Uint64(0))), /no rekey/)
    rejects(rekeyed(() => c.expire(Uint64(0))), /no rekey/)
    rejects(rekeyed(() => c.fill(Uint64(0))), /no rekey/)
    // without the rekey the same calls go on to their own checks
    rejects(() => c.cancel(Uint64(0)), /unknown order/)
  })
})
