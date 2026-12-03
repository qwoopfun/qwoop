import { Global, TransactionType, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as C from '@qwoop/curve'
import * as M from '@qwoop/market'
import { readFileSync } from 'node:fs'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { QwoopFactory } from '../smart_contracts/qwoop_factory/contract.algo'

/**
 * Offline tests for QwoopFactory (curve phase + Qwoop Window), on the algorand-typescript emulator.
 * Every number is checked against packages/curve, and after every call the money invariant holds:
 *   ALGO received - ALGO paid out = liabilities + MBR held (asset + curve boxes + holder boxes).
 * The emulator does not move balances, so the in-contract solvency check is exercised on LocalNet (C3).
 */

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const LAUNCH_FEE = 10_000_000n
const LAUNCH_ROUND = 1_000n
const CAP = C.windowWalletCap(P, F)
const MIN = C.MIN_WINDOW_DEPOSIT

const ctx = new TestExecutionContext()

const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())

/**
 * A call that throws leaves its group active in the emulator, and every later call would run
 * inside it (with the old sender). Close it, so each call gets its own group, as on chain.
 */
function closeScope(): void {
  if (ctx.txn.hasActiveGroup) ctx.txn.createScope([]).execute(() => undefined)
}

/** Expects `fn` to be rejected with `re`, then closes the dangling group. */
function rejects(fn: () => unknown, re?: RegExp): void {
  expect(fn).toThrow(re)
  closeScope()
}

class Harness {
  readonly f: QwoopFactory
  readonly app: Application
  readonly platform: Account
  readonly creator: Account
  /** ALGO received minus ALGO paid out, as seen from outside. */
  cash = 0n
  /** Accounts that may hold boxes, to count the MBR held. */
  readonly holders: Account[] = []
  asset!: Asset
  /** Inner payments of the last call made through `call`. */
  payouts: { receiver: Account; amount: bigint }[] = []
  /** Inner asset configs of the last call made through `call`. */
  configs: unknown[] = []

  constructor() {
    this.platform = ctx.any.account()
    this.creator = ctx.any.account()
    this.f = ctx.contract.create(QwoopFactory)
    this.f.createApplication(this.platform, ctx.any.application())
    this.app = ctx.ledger.getApplicationForContract(this.f)
    ctx.ledger.patchAccountData(this.app.address, { account: { balance: Uint64(10n ** 18n), minBalance: Uint64(0) } })
    this.holders.push(this.creator)
  }

  get boxMbr(): bigint {
    return n(this.f.holderBoxMbr())
  }

  account(): Account {
    const a = ctx.any.account()
    this.holders.push(a)
    return a
  }

  round(r: bigint): void {
    ctx.ledger.patchGlobalData({ round: Uint64(r) })
  }

  /** Runs one app call from `sender` that receives `amountIn`, and books the payouts. */
  call<T>(sender: Account, amountIn: bigint, fn: () => T): T {
    ctx.defaultSender = sender
    const groupsBefore = ctx.txn.groups.length
    const result = fn()
    // each call must run in its own group, or Txn.sender and the inner txns would be stale
    expect(ctx.txn.groups.length).toBe(groupsBefore + 1)
    this.payouts = []
    this.configs = []
    for (const g of ctx.txn.lastGroup.itxnGroups) {
      for (const t of g.itxns) {
        if (t.type === TransactionType.Payment) {
          const p = t as unknown as { receiver: Account; amount: unknown }
          this.payouts.push({ receiver: p.receiver, amount: n(p.amount) })
        } else if (t.type === TransactionType.AssetConfig) {
          this.configs.push(t)
        }
      }
    }
    this.cash += amountIn
    this.cash -= this.payouts.reduce((s, p) => s + p.amount, 0n)
    return result
  }

  pay(sender: Account, amount: bigint) {
    return ctx.any.txn.payment({ sender, receiver: this.app.address, amount: Uint64(amount) })
  }

  launch(creatorDeposit = 0n): Asset {
    this.round(LAUNCH_ROUND)
    const cost = n(this.f.launchCost(Uint64(creatorDeposit)))
    const id = this.call(this.creator, cost, () =>
      this.f.launch(this.pay(this.creator, cost), 'Test', 'TST', 'ipfs://x', ctx.any.bytes(32), Uint64(creatorDeposit)),
    )
    this.asset = ctx.ledger.getAsset(id)
    return this.asset
  }

  deposit(who: Account, amount: bigint): bigint {
    const first = n(this.f.depositOf(this.asset, who)) === 0n
    const paid = amount + (first ? this.boxMbr : 0n)
    return n(this.call(who, paid, () => this.f.deposit(this.pay(who, paid), this.asset)))
  }

  buy(who: Account, algoIn: bigint, minOut = 0n): bigint {
    // the box is charged on top only if no balance box exists after the window claim
    const willHaveBox =
      n(this.f.balanceOf(this.asset, who)) > 0n || (n(this.f.depositOf(this.asset, who)) > 0n && who !== this.creator)
    const paid = algoIn + (willHaveBox ? 0n : this.boxMbr)
    return n(this.call(who, paid, () => this.f.buy(this.pay(who, paid), this.asset, Uint64(minOut))))
  }

  sell(who: Account, tokens: bigint, minOut = 0n): bigint {
    return n(this.call(who, 0n, () => this.f.sell(this.asset, Uint64(tokens), Uint64(minOut))))
  }

  settle(by: Account): void {
    this.call(by, 0n, () => this.f.settleWindow(this.asset))
  }

  claim(by: Account, holder: Account): bigint {
    return n(this.call(by, 0n, () => this.f.claimWindow(this.asset, holder)))
  }

  curve() {
    const c = this.f.getCurve(this.asset)
    return {
      realAlgo: n(c.realAlgo),
      tokenReserve: n(c.tokenReserve),
      creatorFees: n(c.creatorFees),
      liquidityFund: n(c.liquidityFund),
      creatorLocked: n(c.creatorLocked),
      windowDeposits: n(c.windowDeposits),
      windowTokens: n(c.windowTokens),
      windowRefund: n(c.windowRefund),
      windowClaimed: n(c.windowClaimed),
      settled: Boolean(c.settled.valueOf()),
      completed: Boolean(c.completed.valueOf()),
    }
  }

  /** cash = liabilities + every MBR the app holds. */
  expectBalanced(): void {
    let boxes = 0n
    for (const h of this.holders) {
      if (n(this.f.depositOf(this.asset, h)) > 0n) boxes++
      if (n(this.f.balanceOf(this.asset, h)) > 0n) boxes++
    }
    const launches = n(this.f.launches.value)
    const mbr = launches * (n(Global.assetCreateMinBalance) + n(this.f.curveBoxMbr())) + boxes * this.boxMbr
    expect(this.cash).toBe(n(this.f.liabilities.value) + mbr)
  }
}

afterEach(() => ctx.reset())

// -------------------------------------------------------------------------------------------- launch

describe('launch', () => {
  it('creates a fresh curve with the window open and every ASA role empty', () => {
    const h = new Harness()
    const asset = h.launch()
    const c = h.curve()
    expect(c.realAlgo).toBe(0n)
    expect(c.tokenReserve).toBe(P.supply)
    expect(c.settled).toBe(false)
    expect(h.f.windowOpen(asset)).toBe(true)
    expect(n(h.f.platformFees.value)).toBe(LAUNCH_FEE)

    expect(h.configs).toHaveLength(1)
    const cfg = h.configs[0] as { total: unknown; decimals: unknown; manager: Account; reserve: Account; freeze: Account; clawback: Account }
    expect(n(cfg.total)).toBe(P.supply)
    expect(n(cfg.decimals)).toBe(6n)
    for (const role of [cfg.manager, cfg.reserve, cfg.freeze, cfg.clawback]) expect(role).toEqual(Global.zeroAddress)
    h.expectBalanced()
  })

  it('rejects a payment that is not exactly launchCost', () => {
    const h = new Harness()
    h.round(LAUNCH_ROUND)
    const cost = n(h.f.launchCost(0))
    ctx.defaultSender = h.creator
    rejects(() => h.f.launch(h.pay(h.creator, cost + 1n), 'T', 'T', '', ctx.any.bytes(32), 0), /wrong launch payment/)
  })

  it('takes the creator deposit into the window, with the same cap and minimum', () => {
    const h = new Harness()
    h.launch(CAP)
    expect(n(h.f.depositOf(h.asset, h.creator))).toBe(CAP)
    expect(h.curve().windowDeposits).toBe(CAP)
    h.expectBalanced()

    const h2 = new Harness()
    h2.round(LAUNCH_ROUND)
    ctx.defaultSender = h2.creator
    const over = n(h2.f.launchCost(Uint64(CAP + 1n)))
    rejects(() => h2.f.launch(h2.pay(h2.creator, over), 'T', 'T', '', ctx.any.bytes(32), Uint64(CAP + 1n)), /window wallet cap/)
    const under = n(h2.f.launchCost(Uint64(MIN - 1n)))
    rejects(() => h2.f.launch(h2.pay(h2.creator, under), 'T', 'T', '', ctx.any.bytes(32), Uint64(MIN - 1n)), /deposit below minimum/)
  })
})

// -------------------------------------------------------------------------------------------- window

describe('the window', () => {
  it('accepts deposits for WINDOW_ROUNDS rounds, counting the launch round', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS - 1n)
    h.deposit(a, MIN)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    expect(h.f.windowOpen(h.asset)).toBe(false)
    rejects(() => h.deposit(a, MIN), /window closed/)
  })

  it('caps the total deposit per wallet at the cost of 2% of supply', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    expect(h.deposit(a, CAP - MIN)).toBe(CAP - MIN)
    expect(h.deposit(a, MIN)).toBe(CAP)
    rejects(() => h.deposit(a, MIN), /window wallet cap/)
    h.expectBalanced()
  })

  it('rejects deposits below the minimum and first deposits that do not cover the box', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    rejects(() => h.deposit(a, MIN - 1n), /deposit below minimum/)
    ctx.defaultSender = a
    rejects(() => h.f.deposit(h.pay(a, h.boxMbr), h.asset), /payment must cover the deposit box/)
  })

  it('blocks buy, sell and settle while the window is open', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    h.deposit(a, MIN)
    rejects(() => h.buy(a, 1_000_000n), /window open/)
    rejects(() => h.sell(a, 1n), /window open/)
    rejects(() => h.settle(a), /window open/)
    rejects(() => h.claim(a, a), /window open/)
  })

  it('settles as one buy on the fresh curve and pays everyone the same price', () => {
    const h = new Harness()
    h.launch(50_000_000n)
    const wallets = [h.account(), h.account(), h.account()]
    const amounts = [CAP, 7_000_000n, 123_456_789n]
    wallets.forEach((w, i) => h.deposit(w, amounts[i]))
    const total = 50_000_000n + amounts.reduce((s, a) => s + a, 0n)

    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    const keeper = h.account()
    h.settle(keeper)
    const q = C.settleWindow(P, F, C.initialState(P), total)
    const c = h.curve()
    expect(c.settled).toBe(true)
    expect(c.windowTokens).toBe(q.tokensOut)
    expect(c.windowRefund).toBe(q.refund)
    expect(c.realAlgo).toBe(q.next.realAlgo)
    expect(c.tokenReserve).toBe(q.next.tokenReserve)
    expect(c.creatorFees).toBe(q.fee.creator)
    expect(n(h.f.platformFees.value)).toBe(LAUNCH_FEE + q.fee.platform)
    h.expectBalanced()
    rejects(() => h.settle(keeper), /already settled/)

    // claims: same price for all, creator locked, third parties can claim for others
    let sum = 0n
    wallets.forEach((w, i) => {
      const tokens = h.claim(keeper, w)
      expect(tokens).toBe(C.windowShare(q, total, amounts[i]).tokens)
      expect(n(h.f.balanceOf(h.asset, w))).toBe(tokens)
      sum += tokens
      h.expectBalanced()
    })
    const creatorTokens = h.claim(keeper, h.creator)
    expect(creatorTokens).toBe(C.windowShare(q, total, 50_000_000n).tokens)
    expect(h.curve().creatorLocked).toBe(creatorTokens)
    expect(n(h.f.balanceOf(h.asset, h.creator))).toBe(0n)
    // the creator's deposit box MBR goes back to the creator, not to the keeper
    expect(h.payouts).toEqual([{ receiver: h.creator, amount: h.boxMbr }])
    sum += creatorTokens

    expect(sum).toBeLessThanOrEqual(q.tokensOut)
    expect(q.tokensOut - sum).toBeLessThan(4n)
    rejects(() => h.claim(keeper, wallets[0]), /no deposit/)
    h.expectBalanced()
  })

  it('settles an empty window as a no-op, then trades like a normal curve', () => {
    const h = new Harness()
    h.launch()
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS + 5n)
    const a = h.account()
    const out = h.buy(a, 10_000_000n)
    const q = C.quoteBuy(P, F, C.initialState(P), 10_000_000n)
    expect(out).toBe(q.tokensOut)
    expect(h.curve().settled).toBe(true)
    expect(h.curve().realAlgo).toBe(q.next.realAlgo)
    h.expectBalanced()
  })

  it('settles and claims automatically on the first trade after the window', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    const b = h.account()
    h.deposit(a, 100_000_000n)
    h.deposit(b, 20_000_000n)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)

    const settle = C.settleWindow(P, F, C.initialState(P), 120_000_000n)
    const shareA = C.windowShare(settle, 120_000_000n, 100_000_000n).tokens
    const out = h.buy(a, 5_000_000n)
    const q = C.quoteBuy(P, F, settle.next, 5_000_000n)
    expect(out).toBe(q.tokensOut)
    expect(n(h.f.balanceOf(h.asset, a))).toBe(shareA + q.tokensOut)
    expect(n(h.f.depositOf(h.asset, a))).toBe(0n)
    h.expectBalanced()

    // b never claimed: selling claims first, then sells half the share
    const shareB = C.windowShare(settle, 120_000_000n, 20_000_000n).tokens
    const half = shareB / 2n
    const algoOut = h.sell(b, half)
    expect(algoOut).toBe(C.quoteSell(P, F, q.next, half).algoOut)
    expect(n(h.f.balanceOf(h.asset, b))).toBe(shareB - half)
    h.expectBalanced()
  })

  it('fills the whole curve when deposits overshoot, and refunds the rest pro-rata', () => {
    const h = new Harness()
    h.launch()
    const wallets = Array.from({ length: 130 }, () => h.account())
    for (const w of wallets) h.deposit(w, CAP)
    const total = CAP * 130n
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    const keeper = h.account()
    h.settle(keeper)

    const q = C.settleWindow(P, F, C.initialState(P), total)
    expect(q.completesCurve).toBe(true)
    const c = h.curve()
    expect(c.completed).toBe(true)
    expect(c.tokenReserve).toBe(C.graduationReserve(P))
    expect(c.windowRefund).toBe(q.refund)
    rejects(() => h.buy(keeper, 1_000_000n), /curve complete/)

    let refunds = 0n
    for (const w of wallets) {
      h.claim(keeper, w)
      const paid = h.payouts
      expect(paid).toHaveLength(1)
      expect(paid[0].receiver).toEqual(w)
      expect(paid[0].amount).toBe(C.windowShare(q, total, CAP).refund)
      refunds += paid[0].amount
    }
    // after the last claim the refund dust joins the liquidity fund
    expect(h.curve().liquidityFund).toBe(q.fee.liquidity + (q.refund - refunds))
    h.expectBalanced()
  })
})

// -------------------------------------------------------------------------------------------- property test

describe('properties (random windows and trades, checked against packages/curve)', () => {
  it('stays equal to packages/curve and keeps the money invariant', () => {
    const deposit = fc.bigInt({ min: MIN, max: CAP })
    const step = fc.oneof(
      fc.record({ kind: fc.constant('buy' as const), who: fc.nat(5), algo: fc.bigInt({ min: 200_000n, max: 3_000_000_000n }) }),
      fc.record({ kind: fc.constant('sell' as const), who: fc.nat(5), part: fc.integer({ min: 1, max: 100 }) }),
    )
    fc.assert(
      fc.property(
        fc.option(deposit, { nil: undefined }),
        fc.array(deposit, { minLength: 0, maxLength: 5 }),
        fc.array(step, { maxLength: 12 }),
        (creatorDeposit, deposits, steps) => {
          ctx.reset()
          const h = new Harness()
          h.launch(creatorDeposit ?? 0n)
          const traders = Array.from({ length: 6 }, () => h.account())
          deposits.forEach((d, i) => h.deposit(traders[i], d))
          const total = (creatorDeposit ?? 0n) + deposits.reduce((s, d) => s + d, 0n)
          h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)

          // model
          let state = C.initialState(P)
          const bal = new Map<number, bigint>()
          if (total > 0n) {
            const q = C.settleWindow(P, F, state, total)
            state = q.next
            deposits.forEach((d, i) => bal.set(i, C.windowShare(q, total, d).tokens))
          }

          for (const s of steps) {
            const who = traders[s.who]
            if (s.kind === 'buy') {
              const q = C.quoteBuy(P, F, state, s.algo)
              const out = h.buy(who, s.algo)
              expect(out).toBe(q.tokensOut)
              state = q.next
              bal.set(s.who, (bal.get(s.who) ?? 0n) + q.tokensOut)
              if (q.completesCurve) break
            } else {
              const have = bal.get(s.who) ?? 0n
              const amount = (have * BigInt(s.part)) / 100n
              if (amount === 0n) continue
              let q: C.SellQuote
              try {
                q = C.quoteSell(P, F, state, amount)
              } catch {
                rejects(() => h.sell(who, amount))
                continue
              }
              expect(h.sell(who, amount)).toBe(q.algoOut)
              state = q.next
              bal.set(s.who, have - amount)
            }
            const c = h.curve()
            expect(c.realAlgo).toBe(state.realAlgo)
            expect(c.tokenReserve).toBe(state.tokenReserve)
            h.expectBalanced()
          }

          // everyone still unclaimed can claim, and nobody gets more than the window bought
          for (let i = 0; i < deposits.length; i++) {
            if (n(h.f.depositOf(h.asset, traders[i])) > 0n) h.claim(traders[0], traders[i])
            expect(n(h.f.balanceOf(h.asset, traders[i]))).toBe(bal.get(i) ?? 0n)
          }
          if (creatorDeposit && n(h.f.depositOf(h.asset, h.creator)) > 0n) h.claim(traders[0], h.creator)
          h.expectBalanced()
          const c = h.curve()
          expect(c.windowClaimed).toBe(c.windowDeposits)
        },
      ),
      { numRuns: 40 },
    )
  })
})

// -------------------------------------------------------------------------------------------- events -> @qwoop/market

describe('events, decoded with @qwoop/market', () => {
  it('match the ARC-56 spec of the compiled contract', () => {
    const arc56 = JSON.parse(
      readFileSync(new URL('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json', import.meta.url), 'utf8'),
    ) as { events: { name: string; args: { name: string; type: string }[] }[] }
    const fromArc56 = Object.fromEntries(arc56.events.map((e) => [e.name, e.args.map((a) => [a.name, a.type])]))
    const fromMarket = Object.fromEntries(
      Object.entries(M.FACTORY_EVENT_SPECS).map(([name, args]) => [name, args.map(([f, t]) => [f, t])]),
    )
    expect(fromMarket).toEqual(fromArc56)
  })

  it('use the selectors the compiled TEAL logs (the emulator encodes events differently, so bytes are checked here and on LocalNet)', () => {
    const teal = readFileSync(
      new URL('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.approval.teal', import.meta.url),
      'utf8',
    )
    for (const name of Object.keys(M.FACTORY_EVENT_SPECS) as M.FactoryEventName[]) {
      const selector = Buffer.from(M.eventSelector(name, M.FACTORY_EVENT_SPECS[name].map(([, t]) => t))).toString('hex')
      // pushbytes, or a bytecblock constant when the event is emitted from more than one place
      expect(teal).toContain(`0x${selector}`)
      expect(teal).toContain(`// method "${M.eventSignature(name)}"`)
    }
  })
})
