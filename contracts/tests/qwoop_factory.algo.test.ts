import { Global, TransactionType, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset, uint64 } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as C from '@qwoop/curve'
import * as M from '@qwoop/market'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { tinymanPoolAddress } from '../smart_contracts/lib/tinyman.algo'
import { QwoopFactory } from '../smart_contracts/qwoop_factory/contract.algo'
import { addressText, emulatorEvent, isqrt, selectorHex } from './helpers'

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
/** Most tokens one wallet (or the creator's first buy) may get: 2% of the supply. */
const MAX_SHARE = (P.supply * C.WINDOW_WALLET_SHARE_BPS) / 10_000n
const CREATOR_BOUGHT = 'CreatorBought(uint64,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64)'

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
  /** The token's launch id: every method but launch takes it. */
  lid!: uint64
  /** Inner payments of the last call made through `call`. */
  payouts: { receiver: Account; amount: bigint }[] = []
  /** Inner asset configs of the last call made through `call`. */
  configs: unknown[] = []
  /** Inner asset transfers of the last call made through `call`. */
  axfers: { asset: bigint; receiver: Account; amount: bigint }[] = []
  /** Inner app calls of the last call made through `call`. */
  appls: unknown[] = []
  /** Size of each inner group of the last call. */
  itxnGroupSizes: number[] = []
  /** Tokens graduated by this harness (each holds one LP opt-in MBR). */
  graduated = 0n
  /** The token's pool account, once registered in the emulator. */
  pool?: Account

  /** ARC-28 events of the app call of the last group (its ABI return log left out). */
  get logs(): Uint8Array[] {
    const t = ctx.txn.lastGroup.transactions.find((x) => x.type === TransactionType.ApplicationCall) as unknown as {
      appLogs: { asUint8Array(): Uint8Array }[]
    }
    const isReturn = (l: Uint8Array) => Buffer.from(l.subarray(0, 4)).toString('hex') === '151f7c75'
    return t.appLogs.map((l) => l.asUint8Array()).filter((l) => !isReturn(l))
  }

  /** Kinds of the inner txns of the last call, in order (the emulator records grouped inner txns one by one). */
  get itxnKinds(): string[] {
    const kind: Record<string, string> = {
      [String(TransactionType.Payment)]: 'pay',
      [String(TransactionType.AssetTransfer)]: 'axfer',
      [String(TransactionType.ApplicationCall)]: 'appl',
      [String(TransactionType.AssetConfig)]: 'acfg',
    }
    return ctx.txn.lastGroup.itxnGroups.flatMap((g) => g.itxns.map((t) => kind[String(t.type)] ?? 'other'))
  }

  readonly vault: Application
  readonly tinyman: Application

  constructor(tinymanId?: bigint) {
    this.platform = ctx.any.account()
    this.creator = ctx.any.account()
    this.vault = ctx.any.application()
    this.tinyman = tinymanId === undefined ? ctx.any.application() : ctx.any.application({ applicationId: Uint64(tinymanId) })
    this.f = ctx.contract.create(QwoopFactory)
    this.f.createApplication(this.platform, this.vault, this.tinyman, ctx.any.application(), ctx.any.account(), ctx.any.account())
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
    this.axfers = []
    this.appls = []
    this.itxnGroupSizes = []
    for (const g of ctx.txn.lastGroup.itxnGroups) {
      this.itxnGroupSizes.push(g.itxns.length)
      for (const t of g.itxns) {
        if (t.type === TransactionType.Payment) {
          const p = t as unknown as { receiver: Account; amount: unknown }
          this.payouts.push({ receiver: p.receiver, amount: n(p.amount) })
        } else if (t.type === TransactionType.AssetConfig) {
          this.configs.push(t)
        } else if (t.type === TransactionType.AssetTransfer) {
          const x = t as unknown as { xferAsset: Asset; assetReceiver: Account; assetAmount: unknown }
          this.axfers.push({ asset: n(x.xferAsset.id), receiver: x.assetReceiver, amount: n(x.assetAmount) })
        } else if (t.type === TransactionType.ApplicationCall) {
          this.appls.push(t)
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

  /** Launches a token; `creatorBuy` is the creator's first buy, before the window (0: none). */
  launch(creatorBuy = 0n): Asset {
    this.round(LAUNCH_ROUND)
    this.lid = Uint64(n(this.f.launches.value))
    const cost = n(this.f.launchCost(Uint64(creatorBuy)))
    const id = this.call(this.creator, cost, () =>
      this.f.launch(this.pay(this.creator, cost), 'Test', 'TST', 'ipfs://x', ctx.any.bytes(32), Uint64(creatorBuy)),
    )
    this.asset = ctx.ledger.getAsset(id)
    return this.asset
  }

  deposit(who: Account, amount: bigint): bigint {
    const first = n(this.f.depositOf(this.lid, who)) === 0n
    const paid = amount + (first ? this.boxMbr : 0n)
    return n(this.call(who, paid, () => this.f.deposit(this.pay(who, paid), this.lid)))
  }

  buy(who: Account, algoIn: bigint, minOut = 0n): bigint {
    // the box is charged on top only if no balance box exists after the window claim
    const willHaveBox =
      n(this.f.balanceOf(this.lid, who)) > 0n || (n(this.f.depositOf(this.lid, who)) > 0n && who !== this.creator)
    const paid = algoIn + (willHaveBox ? 0n : this.boxMbr)
    return n(this.call(who, paid, () => this.f.buy(this.pay(who, paid), this.lid, Uint64(minOut))))
  }

  sell(who: Account, tokens: bigint, minOut = 0n): bigint {
    return n(this.call(who, 0n, () => this.f.sell(this.lid, Uint64(tokens), Uint64(minOut))))
  }

  settle(by: Account): void {
    this.call(by, 0n, () => this.f.settleWindow(this.lid))
  }

  claim(by: Account, holder: Account): bigint {
    return n(this.call(by, 0n, () => this.f.claimWindow(this.lid, holder)))
  }

  /** Fills the curve through the window: 130 full wallets overshoot it. Returns the wallets. */
  fillByWindow(): Account[] {
    this.launch()
    const wallets = Array.from({ length: 130 }, () => this.account())
    for (const w of wallets) this.deposit(w, CAP)
    this.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    this.settle(wallets[0])
    return wallets
  }

  /**
   * What a bootstrap leaves on chain: the pool opted in to Tinyman, with its pair, an LP token and
   * no liquidity yet. `issued` > 0 plays an attacker who seeded the pool first.
   */
  bootstrapPool(opts: { issued?: bigint; asset1?: bigint; asset2?: bigint } = {}): { pool: Account; lp: Asset } {
    this.pool ??= ctx.any.account({ address: this.f.poolAddress(this.lid).bytes as never, optedApplications: [this.tinyman] })
    const pool = this.pool
    const lp = ctx.any.asset()
    ctx.ledger.setLocalState(this.tinyman, pool, 'asset_1_id', Uint64(opts.asset1 ?? n(this.asset.id)))
    ctx.ledger.setLocalState(this.tinyman, pool, 'asset_2_id', Uint64(opts.asset2 ?? 0n))
    ctx.ledger.setLocalState(this.tinyman, pool, 'issued_pool_tokens', Uint64(opts.issued ?? 0n))
    ctx.ledger.setLocalState(this.tinyman, pool, 'pool_token_asset_id', Uint64(n(lp.id)))
    return { pool, lp }
  }

  /**
   * Graduates as `by`, with Tinyman played by the ledger: the LP the real pool would mint
   * (floor(sqrt(tokens * algo)) - 1000) is credited to the factory before the call.
   */
  graduate(by: Account, pool: Account, lp: Asset, lpOut: bigint, cost = n(this.f.graduationCost(this.lid))): bigint {
    ctx.ledger.updateAssetHolding(this.app.address, lp, Uint64(lpOut))
    const got = n(this.call(by, cost, () => this.f.graduate(this.pay(by, cost), this.lid, pool)))
    this.graduated++
    return got
  }

  /** Opts `who` in to the token, as a wallet must before claiming the ASA. */
  optIn(who: Account): void {
    ctx.ledger.updateAssetHolding(who, this.asset, Uint64(0))
  }

  claimTokens(by: Account, holder: Account): bigint {
    return n(this.call(by, 0n, () => this.f.claimTokens(this.lid, holder)))
  }

  curve() {
    const c = this.f.getCurve(this.lid)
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
      graduated: Boolean(c.graduated.valueOf()),
      lpAsset: n(c.lpAsset),
      lpLocked: n(c.lpLocked),
    }
  }

  /** cash = liabilities + every MBR the app holds. */
  expectBalanced(): void {
    let boxes = 0n
    for (const h of this.holders) {
      if (n(this.f.depositOf(this.lid, h)) > 0n) boxes++
      if (n(this.f.balanceOf(this.lid, h)) > 0n) boxes++
    }
    const launches = n(this.f.launches.value)
    const mbr =
      launches * (n(Global.assetCreateMinBalance) + n(this.f.curveBoxMbr())) +
      boxes * this.boxMbr +
      this.graduated * n(Global.assetOptInMinBalance)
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
    expect(h.f.windowOpen(h.lid)).toBe(true)
    expect(n(h.f.platformFees.value)).toBe(LAUNCH_FEE)

    expect(h.configs).toHaveLength(1)
    const cfg = h.configs[0] as { total: unknown; decimals: unknown; manager: Account; reserve: Account; freeze: Account; clawback: Account }
    expect(n(cfg.total)).toBe(P.supply)
    expect(n(cfg.decimals)).toBe(6n)
    for (const role of [cfg.manager, cfg.reserve, cfg.freeze, cfg.clawback]) expect(role).toEqual(Global.zeroAddress)
    h.expectBalanced()
  })

  it('rejects a payment that is not exactly launchCost, which adds the first buy and no box', () => {
    const h = new Harness()
    h.round(LAUNCH_ROUND)
    const cost = n(h.f.launchCost(0))
    expect(cost).toBe(LAUNCH_FEE + n(Global.assetCreateMinBalance) + n(h.f.curveBoxMbr()))
    // the first buy's tokens are counted in the curve box (creatorLocked): no holder box to pay for
    expect(n(h.f.launchCost(Uint64(MIN)))).toBe(cost + MIN)
    expect(n(h.f.launchCost(Uint64(CAP)))).toBe(cost + CAP)
    ctx.defaultSender = h.creator
    rejects(() => h.f.launch(h.pay(h.creator, cost + 1n), 'T', 'T', '', ctx.any.bytes(32), 0), /wrong launch payment/)
    rejects(() => h.f.launch(h.pay(h.creator, cost + MIN - 1n), 'T', 'T', '', ctx.any.bytes(32), Uint64(MIN)), /wrong launch payment/)
    rejects(() => h.f.launch(h.pay(h.creator, cost), 'T', 'T', '', ctx.any.bytes(32), Uint64(MIN)), /wrong launch payment/)
  })

  it('executes the creator first buy at launch, before the window: start price, normal fee, at most 2%, locked', () => {
    for (const amount of [MIN, 1_000_000n, 50_000_000n, CAP]) {
      const h = new Harness()
      h.launch(amount)
      const q = C.quoteCreatorBuy(P, F, amount)
      // the whole amount is spent (nothing to refund below the cap), on the fresh curve
      expect(q).toEqual(C.quoteBuy(P, F, C.initialState(P), amount))
      expect(q.algoSpent).toBe(amount)
      expect(q.refund).toBe(0n)
      expect(q.completesCurve).toBe(false)
      const c = h.curve()
      expect(c.creatorLocked).toBe(q.tokensOut)
      expect(c.creatorLocked).toBeLessThanOrEqual(MAX_SHARE)
      expect(c.realAlgo).toBe(q.next.realAlgo)
      expect(c.tokenReserve).toBe(q.next.tokenReserve)
      // the normal 1% fee, split 60/30/10
      expect(c.creatorFees).toBe(q.fee.creator)
      expect(c.liquidityFund).toBe(q.fee.liquidity)
      expect(n(h.f.platformFees.value)).toBe(LAUNCH_FEE + q.fee.platform)
      expect(q.fee.creator + q.fee.platform + q.fee.liquidity).toBe(q.algoSpent - q.netAlgo)
      // solvency right after the launch: the app owes the launch fee and the whole buy
      expect(n(h.f.liabilities.value)).toBe(LAUNCH_FEE + amount)
      // nothing in the window, no box, nothing paid out, and the window opens as usual
      expect(c.windowDeposits).toBe(0n)
      expect(c.settled).toBe(false)
      expect(c.completed).toBe(false)
      expect(n(h.f.depositOf(h.lid, h.creator))).toBe(0n)
      expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(0n)
      expect(h.f.windowOpen(h.lid)).toBe(true)
      expect(h.payouts).toEqual([])
      expect(h.configs).toHaveLength(1)
      h.expectBalanced()
    }
    // the cap is the cost of 2% on the fresh curve
    expect(C.quoteCreatorBuy(P, F, CAP).tokensOut).toBeLessThanOrEqual(MAX_SHARE)
  })

  it('buys nothing with a first buy of 0: the curve stays fresh', () => {
    const h = new Harness()
    h.launch(0n)
    const c = h.curve()
    expect(c.creatorLocked).toBe(0n)
    expect(c.realAlgo).toBe(0n)
    expect(c.tokenReserve).toBe(P.supply)
    expect(c.creatorFees).toBe(0n)
    expect(n(h.f.liabilities.value)).toBe(LAUNCH_FEE)
    h.expectBalanced()
  })

  it('rejects a first buy above the cap or below the minimum', () => {
    const h = new Harness()
    h.round(LAUNCH_ROUND)
    ctx.defaultSender = h.creator
    const launchWith = (amount: bigint) => {
      const cost = n(h.f.launchCost(Uint64(amount)))
      ctx.defaultSender = h.creator
      return () => h.f.launch(h.pay(h.creator, cost), 'T', 'T', '', ctx.any.bytes(32), Uint64(amount))
    }
    rejects(launchWith(CAP + 1n), /creator buy cap/)
    rejects(launchWith(10n * CAP), /creator buy cap/)
    rejects(launchWith(MIN - 1n), /buy below minimum/)
    rejects(launchWith(1n), /buy below minimum/)
    // a huge first buy is refused by the cap, before its cost could overflow
    rejects(() => h.f.launch(h.pay(h.creator, 0n), 'T', 'T', '', ctx.any.bytes(32), Uint64(2n ** 64n - 1n)), /creator buy cap/)
    expect(n(h.f.launches.value)).toBe(0n)
  })

  it('logs Launched, then CreatorBought with the buy and the curve after it (no Traded, no Deposited)', () => {
    const h = new Harness()
    h.launch(CAP)
    const q = C.quoteCreatorBuy(P, F, CAP)
    const creator = Buffer.from(pkOf(h.creator)).toString('hex')
    const logs = h.logs
    expect(logs).toHaveLength(2)
    expect(emulatorEvent(logs[0], { launchId: 'u64', asset: 'u64', creator: 'address', creatorBuy: 'u64', round: 'u64' })).toEqual({
      launchId: n(h.lid),
      asset: n(h.asset.id),
      creator,
      creatorBuy: CAP,
      round: LAUNCH_ROUND,
    })
    expect(
      emulatorEvent(logs[1], {
        asset: 'u64',
        creator: 'address',
        algo: 'u64',
        tokens: 'u64',
        feeCreator: 'u64',
        feePlatform: 'u64',
        feeLiquidity: 'u64',
        realAlgo: 'u64',
        tokenReserve: 'u64',
      }),
    ).toEqual({
      asset: n(h.asset.id),
      creator,
      algo: q.algoSpent,
      tokens: q.tokensOut,
      feeCreator: q.fee.creator,
      feePlatform: q.fee.platform,
      feeLiquidity: q.fee.liquidity,
      realAlgo: q.next.realAlgo,
      tokenReserve: q.next.tokenReserve,
    })

    // without a first buy: Launched only, with creatorBuy 0
    const h2 = new Harness()
    h2.launch()
    expect(h2.logs).toHaveLength(1)
    expect(emulatorEvent(h2.logs[0], { launchId: 'u64', asset: 'u64', creator: 'address', creatorBuy: 'u64', round: 'u64' }).creatorBuy).toBe(0n)
  })

  it('addresses each token by its launch id (0, 1, ...), which the caller knows before sending', () => {
    // On a live chain the new ASA id is only known once the transaction is in a block, too late for
    // the box references, so the boxes are keyed by the launch counter instead.
    const h = new Harness()
    const first = h.launch()
    expect(n(h.lid)).toBe(0n)
    const second = h.launch(CAP)
    expect(n(h.lid)).toBe(1n)
    expect(n(h.f.launches.value)).toBe(2n)
    expect(n(h.f.getCurve(Uint64(0)).asset)).toBe(n(first.id))
    expect(n(h.f.getCurve(Uint64(1)).asset)).toBe(n(second.id))
    expect(n(h.f.getCurve(Uint64(0)).creatorLocked)).toBe(0n)
    expect(n(h.f.getCurve(Uint64(1)).creatorLocked)).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    expect(n(h.f.getCurve(Uint64(0)).tokenReserve)).toBe(P.supply)
    h.expectBalanced()
    rejects(() => h.f.getCurve(Uint64(2)), /unknown token/)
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
    expect(h.f.windowOpen(h.lid)).toBe(false)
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
    rejects(() => h.f.deposit(h.pay(a, h.boxMbr), h.lid), /payment must cover the deposit box/)
  })

  it('refuses a window deposit from the creator, who buys at launch', () => {
    const h = new Harness()
    h.launch(CAP)
    rejects(() => h.deposit(h.creator, MIN), /the creator buys at launch/)
    const h2 = new Harness()
    h2.launch()
    rejects(() => h2.deposit(h2.creator, CAP), /the creator buys at launch/)
    expect(h2.curve().windowDeposits).toBe(0n)
    h2.expectBalanced()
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

  it('settles as one buy on the curve the creator first buy left, and pays every depositor the same price', () => {
    const CREATOR_BUY = 50_000_000n
    const h = new Harness()
    h.launch(CREATOR_BUY)
    const cb = C.quoteCreatorBuy(P, F, CREATOR_BUY)
    const wallets = [h.account(), h.account(), h.account()]
    const amounts = [CAP, 7_000_000n, 123_456_789n]
    wallets.forEach((w, i) => h.deposit(w, amounts[i]))
    const total = amounts.reduce((s, a) => s + a, 0n)
    expect(h.curve().windowDeposits).toBe(total)

    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    const keeper = h.account()
    h.settle(keeper)
    const q = C.settleWindow(P, F, cb.next, total)
    expect(q).toEqual(C.quoteBuy(P, F, cb.next, total))
    const c = h.curve()
    expect(c.settled).toBe(true)
    expect(c.windowTokens).toBe(q.tokensOut)
    expect(c.windowRefund).toBe(q.refund)
    expect(c.realAlgo).toBe(q.next.realAlgo)
    expect(c.tokenReserve).toBe(q.next.tokenReserve)
    expect(c.creatorFees).toBe(cb.fee.creator + q.fee.creator)
    expect(c.liquidityFund).toBe(cb.fee.liquidity + q.fee.liquidity)
    expect(n(h.f.platformFees.value)).toBe(LAUNCH_FEE + cb.fee.platform + q.fee.platform)
    // the creator bought first, at the start price: the window pays at least that per token
    expect(q.algoSpent * cb.tokensOut).toBeGreaterThanOrEqual(cb.algoSpent * q.tokensOut)
    h.expectBalanced()
    rejects(() => h.settle(keeper), /already settled/)

    // claims: same price for all depositors, at most 2% each, third parties can claim for others
    let sum = 0n
    wallets.forEach((w, i) => {
      const tokens = h.claim(keeper, w)
      expect(tokens).toBe(C.windowShare(q, total, amounts[i]).tokens)
      expect(tokens).toBeLessThanOrEqual(MAX_SHARE)
      expect(n(h.f.balanceOf(h.lid, w))).toBe(tokens)
      sum += tokens
      h.expectBalanced()
    })
    expect(sum).toBeLessThanOrEqual(q.tokensOut)
    expect(q.tokensOut - sum).toBeLessThan(3n)
    // the creator has no window share: the first buy is already locked
    rejects(() => h.claim(keeper, h.creator), /no deposit/)
    expect(h.curve().creatorLocked).toBe(cb.tokensOut)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(0n)
    rejects(() => h.claim(keeper, wallets[0]), /no deposit/)
    h.expectBalanced()
  })

  it('keeps every capped window wallet at or under 2% after a first buy at the cap', () => {
    const h = new Harness()
    h.launch(CAP)
    const cb = C.quoteCreatorBuy(P, F, CAP)
    const wallets = Array.from({ length: 40 }, () => h.account())
    for (const w of wallets) h.deposit(w, CAP)
    const total = CAP * 40n
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    h.settle(wallets[0])
    const q = C.settleWindow(P, F, cb.next, total)
    expect(q.completesCurve).toBe(false)
    expect(h.curve().windowTokens).toBe(q.tokensOut)
    for (const w of wallets) {
      const got = h.claim(wallets[0], w)
      expect(got).toBe(C.windowShare(q, total, CAP).tokens)
      // the cap in ALGO stays the same, and after the creator's buy it buys a little less than 2%
      expect(got).toBeLessThan(MAX_SHARE)
      expect(got).toBeLessThan(cb.tokensOut)
    }
    expect(h.curve().creatorLocked).toBeLessThanOrEqual(MAX_SHARE)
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

    // after a first buy and an empty window, the first trade goes on the curve the creator left
    const h2 = new Harness()
    h2.launch(CAP)
    const cb = C.quoteCreatorBuy(P, F, CAP)
    h2.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    const b = h2.account()
    const q2 = C.quoteBuy(P, F, cb.next, 10_000_000n)
    expect(h2.buy(b, 10_000_000n)).toBe(q2.tokensOut)
    expect(h2.curve().realAlgo).toBe(q2.next.realAlgo)
    expect(h2.curve().tokenReserve).toBe(q2.next.tokenReserve)
    expect(h2.curve().creatorLocked).toBe(cb.tokensOut)
    h2.expectBalanced()
  })

  it('keeps the first buy locked until graduation: no sell and no claim before it', () => {
    const h = new Harness()
    h.launch(CAP)
    const cb = C.quoteCreatorBuy(P, F, CAP)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    rejects(() => h.sell(h.creator, 1n), /no balance/)
    h.optIn(h.creator)
    rejects(() => h.claimTokens(h.creator, h.creator), /not graduated/)
    // what the creator buys after the window is an ordinary balance, sellable like anyone's;
    // the locked first buy is never part of it
    const got = h.buy(h.creator, 10_000_000n)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(got)
    rejects(() => h.sell(h.creator, got + 1n), /insufficient balance/)
    expect(h.sell(h.creator, got)).toBeGreaterThan(0n)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(0n)
    rejects(() => h.sell(h.creator, 1n), /no balance/)
    expect(h.curve().creatorLocked).toBe(cb.tokensOut)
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
    expect(n(h.f.balanceOf(h.lid, a))).toBe(shareA + q.tokensOut)
    expect(n(h.f.depositOf(h.lid, a))).toBe(0n)
    h.expectBalanced()

    // b never claimed: selling claims first, then sells half the share
    const shareB = C.windowShare(settle, 120_000_000n, 20_000_000n).tokens
    const half = shareB / 2n
    const algoOut = h.sell(b, half)
    expect(algoOut).toBe(C.quoteSell(P, F, q.next, half).algoOut)
    expect(n(h.f.balanceOf(h.lid, b))).toBe(shareB - half)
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

// -------------------------------------------------------------------------------------------- graduation

const TINYMAN_MAINNET = 1_002_541_853n
const REWARD = 2_000_000n

const pkOf = (a: Account): Uint8Array => (a.bytes as unknown as { asUint8Array(): Uint8Array }).asUint8Array()

/** The split the model expects for the harness's complete curve. */
function expectedSplit(h: Harness, afterExit = false) {
  const c = h.curve()
  // the model takes the whole fund and pays the reward out of it first, as the contract does
  const g = C.graduationSplit(P, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, c.liquidityFund, { afterExit })
  expect(g.reward).toBe(c.liquidityFund < REWARD ? c.liquidityFund : REWARD)
  return { ...g, lpOut: isqrt(g.poolTokens * g.poolAlgo) - 1000n }
}

describe('graduation on Tinyman v2', () => {
  it('computes the same pool address as Tinyman (checked on mainnet: the USDC/ALGO pool)', () => {
    // mainnet account 2PIFZW53… has local state in app 1002541853 with asset_1_id 31566704 and asset_2_id 0 (read on 3 Dec 2026)
    const usdcPool = tinymanPoolAddress(Uint64(TINYMAN_MAINNET), Uint64(31_566_704n))
    expect(addressText(pkOf(usdcPool))).toBe('2PIFZW53RHCSFSYMCFUBW4XOCXOMB7XOYQSQ6KGT3KVGJTL4HM6COZRNMM')
  })

  it('pools the real ALGO and the fund at the final curve price, locks the rest and keeps the LP', () => {
    const h = new Harness()
    const wallets = h.fillByWindow()
    for (const w of wallets) h.claim(wallets[0], w)
    const s = expectedSplit(h)
    expect(s.poolAlgo).toBeGreaterThan(40_000_000_000n)
    const liabilitiesBefore = n(h.f.liabilities.value)

    const { pool, lp } = h.bootstrapPool()
    const keeper = h.account()
    expect(n(h.f.graduationCost(h.lid))).toBe(2n * n(Global.assetOptInMinBalance))
    expect(h.graduate(keeper, pool, lp, s.lpOut)).toBe(s.lpOut)

    // inner txns: LP opt-in; [tokens to pool, ALGO to pool, add_initial_liquidity]; [vault MBR, vault opt-in]; locked tokens to the vault; reward
    // (the grouping itself, [axfer, pay, appl] and [pay, appl], is checked in the TEAL below and on LocalNet)
    expect(h.itxnKinds).toEqual(['axfer', 'axfer', 'pay', 'appl', 'pay', 'appl', 'axfer', 'pay'])
    const self = h.app.address
    expect(h.axfers).toEqual([
      { asset: n(lp.id), receiver: self, amount: 0n },
      { asset: n(h.asset.id), receiver: pool, amount: s.poolTokens },
      { asset: n(h.asset.id), receiver: h.vault.address, amount: s.lockedTokens },
    ])
    expect(h.payouts).toEqual([
      { receiver: pool, amount: s.poolAlgo },
      { receiver: h.vault.address, amount: n(Global.assetOptInMinBalance) },
      { receiver: keeper, amount: s.reward },
    ])
    const [tm, vaultCall] = h.appls as { appId: Application; appArgs: (i: number) => unknown; numAppArgs: unknown; accounts: (i: number) => Account; assets: (i: number) => Asset }[]
    expect(n(tm.appId.id)).toBe(n(h.tinyman.id))
    expect(Buffer.from((tm.appArgs(0) as { asUint8Array(): Uint8Array }).asUint8Array()).toString()).toBe('add_initial_liquidity')
    expect(tm.accounts(0)).toEqual(pool)
    expect(n(tm.assets(0).id)).toBe(n(lp.id))
    expect(n(vaultCall.appId.id)).toBe(n(h.vault.id))
    expect(n(vaultCall.assets(0).id)).toBe(n(h.asset.id))
    // the call must match BurnVault's real ABI (the emulator does not route inner calls by selector)
    const vaultSpec = JSON.parse(readFileSync(new URL('../smart_contracts/artifacts/burn_vault/BurnVault.arc56.json', import.meta.url), 'utf8')) as {
      methods: { name: string; args: { type: string }[]; returns: { type: string } }[]
    }
    const optIn = vaultSpec.methods.find((m) => m.name === 'optIn')!
    const signature = `optIn(${optIn.args.map((a) => a.type).join(',')})${optIn.returns.type}`
    const selector = createHash('sha512-256').update(signature).digest().subarray(0, 4)
    const argBytes = (i: number) => Buffer.from((vaultCall.appArgs(i) as { asUint8Array(): Uint8Array }).asUint8Array())
    expect(argBytes(0)).toEqual(selector)
    expect(argBytes(1).toString('hex')).toBe(n(h.asset.id).toString(16).padStart(16, '0'))

    // every token is accounted for: pool + vault + what holders are owed = supply
    const owed = wallets.reduce((sum, w) => sum + n(h.f.balanceOf(h.lid, w)), 0n)
    // the window's rounding dust (under one base unit per depositor) stays here, claimable by nobody (RULES §4.7)
    const dust = P.supply - s.poolTokens - s.lockedTokens - owed
    expect(dust >= 0n && dust < BigInt(wallets.length)).toBe(true)

    const c = h.curve()
    expect(c.graduated).toBe(true)
    expect(c.lpAsset).toBe(n(lp.id))
    expect(c.lpLocked).toBe(s.lpOut)
    expect(c.realAlgo).toBe(0n)
    expect(c.tokenReserve).toBe(0n)
    expect(c.liquidityFund).toBe(0n)
    expect(n(h.f.liabilities.value)).toBe(liabilitiesBefore - s.poolAlgo - s.reward)
    h.expectBalanced()
  })

  it('lets anyone graduate, but only once, only a complete curve, and only into its own empty pool', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    h.deposit(a, CAP)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    h.settle(a)
    ctx.defaultSender = a
    rejects(() => h.f.graduate(h.pay(a, 200_000n), h.lid, h.f.poolAddress(h.lid)), /curve not complete/)

    const h2 = new Harness()
    h2.fillByWindow()
    const keeper = h2.account()
    const cost = n(h2.f.graduationCost(h2.lid))
    const tryGraduate = (pool: Account, amount = cost) => {
      ctx.defaultSender = keeper
      rejects(() => h2.f.graduate(h2.pay(keeper, amount), h2.lid, pool))
    }
    // not bootstrapped yet (a token of its own, so its pool account can stay without Tinyman)
    const h3 = new Harness()
    h3.fillByWindow()
    const bare = ctx.any.account({ address: h3.f.poolAddress(h3.lid).bytes as never })
    ctx.defaultSender = keeper
    rejects(() => h3.f.graduate(h3.pay(keeper, n(h3.f.graduationCost(h3.lid))), h3.lid, bare), /pool not bootstrapped/)
    // any other address, even one opted in to Tinyman
    const pool = h2.bootstrapPool().pool
    ctx.defaultSender = keeper
    const fake = ctx.any.account({ optedApplications: [h2.tinyman] })
    rejects(() => h2.f.graduate(h2.pay(keeper, cost), h2.lid, fake), /not the pool of this token/)
    // an attacker who already seeded the pool (impossible without tokens outside, but never trusted)
    const seeded = h2.bootstrapPool({ issued: 5_000n })
    rejects(() => h2.f.graduate(h2.pay(keeper, cost), h2.lid, seeded.pool), /pool already has liquidity/)
    // a pool of another pair
    h2.bootstrapPool({ asset2: 31_566_704n })
    rejects(() => h2.f.graduate(h2.pay(keeper, cost), h2.lid, pool), /pool pair mismatch/)
    // the right pool, too small a payment (more is refunded: see below)
    const { lp } = h2.bootstrapPool()
    tryGraduate(pool, cost - 1n)

    const s = expectedSplit(h2)
    h2.graduate(keeper, pool, lp, s.lpOut)
    ctx.defaultSender = keeper
    rejects(() => h2.f.graduate(h2.pay(keeper, n(Global.assetOptInMinBalance)), h2.lid, pool), /already graduated/)
    h2.expectBalanced()
  })

  it('still graduates when someone opted the BurnVault in to the token first (griefing)', () => {
    const h = new Harness()
    h.fillByWindow()
    ctx.ledger.updateAssetHolding(h.vault.address, h.asset, Uint64(0))
    expect(n(h.f.graduationCost(h.lid))).toBe(n(Global.assetOptInMinBalance))
    const { pool, lp } = h.bootstrapPool()
    const s = expectedSplit(h)
    h.graduate(h.account(), pool, lp, s.lpOut)
    expect(h.itxnKinds).toEqual(['axfer', 'axfer', 'pay', 'appl', 'axfer', 'pay'])
    expect(h.appls).toHaveLength(1)
    expect(h.axfers.at(-1)).toEqual({ asset: n(h.asset.id), receiver: h.vault.address, amount: s.lockedTokens })
    h.expectBalanced()
  })

  it('refunds a graduation payment above the opt-ins it used', () => {
    const h = new Harness()
    h.fillByWindow()
    const { pool, lp } = h.bootstrapPool()
    const s = expectedSplit(h)
    const keeper = h.account()
    const cost = n(h.f.graduationCost(h.lid))
    h.graduate(keeper, pool, lp, s.lpOut, cost + 7_000n)
    expect(h.payouts.at(-1)).toEqual({ receiver: keeper, amount: 7_000n })
    h.expectBalanced()
  })

  it('refunds the BurnVault opt-in if someone made it between the quote and the graduation', () => {
    const h = new Harness()
    h.fillByWindow()
    const { pool, lp } = h.bootstrapPool()
    const s = expectedSplit(h)
    const keeper = h.account()
    const quoted = n(h.f.graduationCost(h.lid))
    expect(quoted).toBe(2n * n(Global.assetOptInMinBalance))
    // the griefer opts the vault in after the keeper read the cost
    ctx.ledger.updateAssetHolding(h.vault.address, h.asset, Uint64(0))
    h.graduate(keeper, pool, lp, s.lpOut, quoted)
    expect(h.appls).toHaveLength(1)
    expect(h.payouts.at(-1)).toEqual({ receiver: keeper, amount: n(Global.assetOptInMinBalance) })
    h.expectBalanced()
  })

  it('rejects the graduation if Tinyman sends no LP', () => {
    const h = new Harness()
    h.fillByWindow()
    const { pool, lp } = h.bootstrapPool()
    const keeper = h.account()
    ctx.ledger.updateAssetHolding(h.app.address, lp, Uint64(0))
    const cost = n(h.f.graduationCost(h.lid))
    ctx.defaultSender = keeper
    rejects(() => h.f.graduate(h.pay(keeper, cost), h.lid, pool), /no LP received/)
  })
})

describe('a shortfall from outside the contract', () => {
  // e.g. a consensus change that raises minimum balances: the app owes more than it holds
  it('stops new money coming in, but never locks the ways out', () => {
    const h = new Harness()
    h.launch()
    const a = h.account()
    const b = h.account()
    h.deposit(a, CAP)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS + 1n)
    h.settle(a)
    h.claim(a, a)
    h.buy(b, 50_000_000n)
    const short = n(h.f.liabilities.value) - 1n
    ctx.ledger.patchAccountData(h.app.address, { account: { balance: Uint64(short), minBalance: Uint64(0) } })
    expect(h.sell(a, n(h.f.balanceOf(h.lid, a)) / 2n)).toBeGreaterThan(0n)
    expect(h.sell(b, n(h.f.balanceOf(h.lid, b)))).toBeGreaterThan(0n)
    h.expectBalanced()
    // last: the emulator keeps the state a failed call wrote (the chain reverts it)
    ctx.ledger.patchAccountData(h.app.address, { account: { balance: Uint64(n(h.f.liabilities.value) - 1n), minBalance: Uint64(0) } })
    rejects(() => h.buy(b, 10_000_000n), /insolvent/)
    ctx.ledger.patchAccountData(h.app.address, { account: { balance: Uint64(10n ** 18n), minBalance: Uint64(0) } })
  })
})

describe('the way out if graduation never comes', () => {
  const EXIT = 2_592_000n // 30 days
  const T0 = 1_800_000_000n
  const at = (t: bigint) => ctx.ledger.patchGlobalData({ latestTimestamp: Uint64(t) })

  /** A full curve (with a creator first buy at the cap) that nobody graduates. */
  function stuck() {
    const h = new Harness()
    h.launch(CAP)
    const wallets = Array.from({ length: 130 }, () => h.account())
    for (const w of wallets) h.deposit(w, CAP)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    at(T0)
    h.settle(wallets[0])
    return { h, wallets }
  }

  it('keeps a complete curve closed for 30 days, then reopens sells at the curve price, never buys', () => {
    const { h, wallets } = stuck()
    const [a, b] = wallets
    expect(n(h.f.getCurve(h.lid).completedAt)).toBe(T0)
    expect(n(h.f.exitOpensAt(h.lid))).toBe(T0 + EXIT)
    h.claim(a, a)
    const held = n(h.f.balanceOf(h.lid, a))

    at(T0 + EXIT - 1n)
    rejects(() => h.sell(a, held / 2n), /curve complete/)

    at(T0 + EXIT)
    const c = h.curve()
    const want = C.quoteSell(P, F, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, held / 2n, { exitOpen: true })
    expect(h.sell(a, held / 2n)).toBe(want.algoOut)
    rejects(() => h.buy(b, 10_000_000n), /curve complete/)
    // b sells the whole window share: the box goes, its MBR comes back
    h.claim(b, b)
    expect(h.sell(b, n(h.f.balanceOf(h.lid, b)))).toBeGreaterThan(0n)
    expect(h.payouts.some((p) => p.receiver === b && p.amount > n(h.f.holderBoxMbr()))).toBe(true)
    expect(n(h.f.balanceOf(h.lid, b))).toBe(0n)
    h.expectBalanced()
  })

  it('lets the creator sell the locked tokens of the first buy too, but only once the exit is open', () => {
    const { h } = stuck()
    const locked = h.curve().creatorLocked
    expect(locked).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    rejects(() => h.sell(h.creator, 1_000_000n), /curve complete/)
    at(T0 + EXIT - 1n)
    rejects(() => h.sell(h.creator, 1_000_000n), /curve complete/)
    at(T0 + EXIT)
    // nothing to claim from the window: the locked tokens come from the first buy at launch
    rejects(() => h.claim(h.creator, h.creator), /no deposit/)
    const c = h.curve()
    const want = C.quoteSell(P, F, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, locked / 2n, { exitOpen: true })
    expect(h.sell(h.creator, locked / 2n)).toBe(want.algoOut)
    expect(h.curve().creatorLocked).toBe(locked - locked / 2n)
    rejects(() => h.sell(h.creator, locked), /insufficient balance/)
    expect(h.sell(h.creator, locked - locked / 2n)).toBeGreaterThan(0n)
    expect(h.curve().creatorLocked).toBe(0n)
    rejects(() => h.sell(h.creator, 1n), /no balance/)
    h.expectBalanced()
  })

  it('sells the locked first buy before a balance the creator bought after the window, then deletes the box', () => {
    const h = new Harness()
    h.launch(CAP)
    const L = h.curve().creatorLocked
    expect(L).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    const [t1, t2] = [h.account(), h.account()]
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    h.settle(t1)
    // the creator buys on the curve from the same address: an ordinary balance, in a box
    const B = h.buy(h.creator, 10_000_000n)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(B)
    expect(h.curve().creatorLocked).toBe(L)
    h.expectBalanced()
    // other traders complete the curve (the last buy overshoots and is refunded); nobody graduates
    h.buy(t1, 1_000_000_000n)
    at(T0)
    h.buy(t2, 100_000_000_000n)
    expect(h.curve().completed).toBe(true)
    expect(n(h.f.getCurve(h.lid).completedAt)).toBe(T0)
    h.expectBalanced()

    at(T0 + EXIT)
    // first sell: L + B/2, the locked tokens go first (fromLocked = L), then B/2 from the box
    const half = B / 2n
    let c = h.curve()
    const q1 = C.quoteSell(P, F, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, L + half, { exitOpen: true })
    expect(h.sell(h.creator, L + half)).toBe(q1.algoOut)
    expect(h.payouts).toEqual([{ receiver: h.creator, amount: q1.algoOut }])
    c = h.curve()
    expect(c.creatorLocked).toBe(0n)
    expect(c.realAlgo).toBe(q1.next.realAlgo)
    expect(c.tokenReserve).toBe(q1.next.tokenReserve)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(B - half)
    h.expectBalanced()
    // nothing is locked any more (fromLocked = 0): only the box balance is left
    rejects(() => h.sell(h.creator, B - half + 1n), /insufficient balance/)

    // last sell: the rest of the box; the box is deleted and its MBR paid back
    const q2 = C.quoteSell(P, F, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, B - half, { exitOpen: true })
    expect(h.sell(h.creator, B - half)).toBe(q2.algoOut)
    expect(h.payouts).toEqual([{ receiver: h.creator, amount: q2.algoOut + h.boxMbr }])
    c = h.curve()
    expect(c.creatorLocked).toBe(0n)
    expect(c.tokenReserve).toBe(q2.next.tokenReserve)
    expect(n(h.f.balanceOf(h.lid, h.creator))).toBe(0n)
    rejects(() => h.sell(h.creator, 1n), /no balance/)
    h.expectBalanced()
  })

  it('still graduates after the exit opened, with what is left on the curve', () => {
    const { h, wallets } = stuck()
    at(T0 + EXIT)
    h.claim(wallets[0], wallets[0])
    h.sell(wallets[0], n(h.f.balanceOf(h.lid, wallets[0])))
    const { pool, lp } = h.bootstrapPool()
    const s = expectedSplit(h, true)
    expect(h.graduate(wallets[1], pool, lp, s.lpOut)).toBe(s.lpOut)
    expect(n(h.f.exitOpensAt(h.lid))).toBe(0n)
    h.claim(wallets[1], wallets[1])
    rejects(() => h.sell(wallets[1], 1n), /curve complete/)
    h.expectBalanced()
  })
})

describe('after graduation', () => {
  function graduated() {
    const h = new Harness()
    h.launch(CAP)
    const wallets = Array.from({ length: 130 }, () => h.account())
    for (const w of wallets) h.deposit(w, CAP)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    h.settle(wallets[0])
    const { pool, lp } = h.bootstrapPool()
    const s = expectedSplit(h)
    h.graduate(wallets[0], pool, lp, s.lpOut)
    return { h, wallets, s, lp }
  }

  it('sends every holder their tokens as the ASA, the creator included, and nothing more', () => {
    const { h, wallets, s } = graduated()
    let claimed = 0n
    for (const w of [h.creator, ...wallets]) {
      h.optIn(w)
      const got = h.claimTokens(wallets[1], w)
      expect(got).toBeGreaterThan(0n)
      // the creator's first buy, released at graduation, with no box to refund
      if (w === h.creator) {
        expect(got).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
        expect(h.payouts).toEqual([])
      }
      expect(h.axfers).toEqual([{ asset: n(h.asset.id), receiver: w, amount: got }])
      expect(h.payouts.every((p) => p.receiver === w)).toBe(true)
      claimed += got
      rejects(() => h.claimTokens(wallets[1], w), /nothing to claim/)
    }
    const dust = P.supply - claimed - s.poolTokens - s.lockedTokens
    expect(dust >= 0n && dust <= BigInt(wallets.length + 1)).toBe(true)
    expect(h.curve().creatorLocked).toBe(0n)
    h.expectBalanced()
  })

  it('books the refund dust as platform fees when the last window claim comes after graduation', () => {
    const { h, wallets } = graduated()
    expect(h.curve().liquidityFund).toBe(0n)
    const feesBefore = n(h.f.platformFees.value)
    for (const w of [h.creator, ...wallets]) {
      h.optIn(w)
      h.claimTokens(wallets[1], w)
    }
    const c = h.curve()
    expect(c.windowClaimed).toBe(c.windowDeposits)
    const dust = c.windowRefund - n(h.f.getCurve(h.lid).windowRefundPaid)
    expect(dust).toBeGreaterThan(0n)
    // the graduated curve's fund stays empty: nothing is owed to a pool that already exists
    expect(c.liquidityFund).toBe(0n)
    expect(n(h.f.platformFees.value) - feesBefore).toBe(dust)
    h.expectBalanced()
  })

  it('needs the holder opted in, and is closed before graduation', () => {
    const { h, wallets } = graduated()
    rejects(() => h.claimTokens(wallets[1], wallets[2]), /holder not opted in/)

    const h2 = new Harness()
    h2.fillByWindow()
    const w = h2.holders[1]
    h2.optIn(w)
    rejects(() => h2.claimTokens(w, w), /not graduated/)
  })

  it('never sends the LP token and never trades again', () => {
    const { h, wallets, lp } = graduated()
    ctx.defaultSender = wallets[1]
    // claims only ever send the curve's own ASA; there is no launch id for the LP token
    rejects(() => h.f.claimTokens(Uint64(n(h.lid) + 1n), wallets[1]), /unknown token/)
    expect(n(h.f.getCurve(h.lid).asset)).not.toBe(n(lp.id))
    rejects(() => h.buy(wallets[1], 1_000_000n), /curve complete/)
    h.optIn(wallets[1])
    h.claimTokens(wallets[1], wallets[1])
    rejects(() => h.sell(wallets[1], 1n), /curve complete/)
  })
})

describe('identity: the NFD link and the creator attestation (no funds, no state)', () => {
  const lastInner = () => ctx.txn.lastGroup.itxnGroups.flatMap((g) => g.itxns) as unknown as {
    type: unknown
    receiver?: Account
    amount?: unknown
    note?: { toString(): string }
    args?: unknown[]
  }[]
  const text = (b: unknown) => Buffer.from((b as { asUint8Array(): Uint8Array }).asUint8Array()).toString('utf8')

  it('lets only the creator attest, with a 0 ALGO payment to itself and a note naming the launch', () => {
    const h = new Harness()
    h.launch()
    const before = n(h.f.liabilities.value)
    h.call(h.creator, 0n, () => h.f.attest(h.lid, 'https://gh.ali360.cloudns.ch/tinymanorg/asa-list/pull/1'))
    const t = lastInner()
    expect(t).toHaveLength(1)
    expect(t[0].type).toBe(TransactionType.Payment)
    expect(t[0].receiver).toEqual(h.app.address)
    expect(n(t[0].amount)).toBe(0n)
    expect(text(t[0].note)).toBe(`qwoop:attest:${h.lid}:https://gh.ali360.cloudns.ch/tinymanorg/asa-list/pull/1`)
    expect(n(h.f.liabilities.value)).toBe(before)
    ctx.defaultSender = h.account()
    rejects(() => h.f.attest(h.lid, 'mine'), /only the creator/)
  })

  it('links only to qwoop.algo or its segments', () => {
    const h = new Harness()
    for (const name of ['qwoop.algo', 'launch.qwoop.algo']) {
      h.call(h.account(), 0n, () => h.f.linkToNfd(123, name))
      const t = lastInner()
      expect(t).toHaveLength(1)
      expect(t[0].type).toBe(TransactionType.ApplicationCall)
      expect(text(t[0].args![0])).toBe('verify_nfd_addr')
      expect(text(t[0].args![1])).toBe(name)
    }
    ctx.defaultSender = h.account()
    for (const name of ['evil.algo', 'xqwoop.algo', 'qwoop.algo.evil', '.qwoop.algo', 'qwoop.alg']) {
      rejects(() => h.f.linkToNfd(123, name), /only qwoop.algo or its segments/)
    }
  })
})

describe('immutability', () => {
  it('names its version for indexers and wallets', () => {
    expect(new Harness().f.version()).toBe('qwoop-factory/1.1')
  })

  it('has no update, no delete and no method that takes an LP or an arbitrary receiver', () => {
    const arc56 = JSON.parse(
      readFileSync(new URL('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json', import.meta.url), 'utf8'),
    ) as { bareActions: { create: string[]; call: string[] }; methods: { name: string; actions: { create: string[]; call: string[] } }[] }
    const actions = [...arc56.bareActions.create, ...arc56.bareActions.call, ...arc56.methods.flatMap((m) => [...m.actions.create, ...m.actions.call])]
    expect(actions.filter((a) => a === 'UpdateApplication' || a === 'DeleteApplication')).toEqual([])
    const teal = readFileSync(new URL('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.approval.teal', import.meta.url), 'utf8')
    for (const field of ['RekeyTo', 'CloseRemainderTo', 'AssetCloseTo']) expect(teal).not.toContain(`itxn_field ${field}`)
    // grouped inner submissions: graduate's [axfer, pay, appl], the BurnVault opt-in [pay, appl] and
    // harvest's remove_liquidity [axfer, appl] -> four itxn_next
    expect((teal.match(/^\s*itxn_next\b/gm) ?? []).length).toBe(4)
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
        (creatorBuy, deposits, steps) => {
          ctx.reset()
          const h = new Harness()
          h.launch(creatorBuy ?? 0n)
          const traders = Array.from({ length: 6 }, () => h.account())
          deposits.forEach((d, i) => h.deposit(traders[i], d))
          const total = deposits.reduce((s, d) => s + d, 0n)
          h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)

          // model: the creator's first buy at launch, then the window on the curve it left
          const firstBuy = creatorBuy === undefined ? undefined : C.quoteCreatorBuy(P, F, creatorBuy)
          let state = firstBuy?.next ?? C.initialState(P)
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
            if (n(h.f.depositOf(h.lid, traders[i])) > 0n) h.claim(traders[0], traders[i])
            expect(n(h.f.balanceOf(h.lid, traders[i]))).toBe(bal.get(i) ?? 0n)
          }
          h.expectBalanced()
          const c = h.curve()
          expect(c.windowClaimed).toBe(c.windowDeposits)
          expect(c.creatorLocked).toBe(firstBuy?.tokensOut ?? 0n)
        },
      ),
      { numRuns: 40 },
    )
  })

  it('gives the creator at most 2% at any allowed first buy, then every capped window wallet at most 2%, at a price no lower', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: MIN, max: CAP }),
        fc.array(fc.bigInt({ min: MIN, max: CAP }), { minLength: 1, maxLength: 8 }),
        (creatorBuy, deposits) => {
          ctx.reset()
          const h = new Harness()
          h.launch(creatorBuy)
          const cb = C.quoteCreatorBuy(P, F, creatorBuy)
          const c0 = h.curve()
          expect(c0.creatorLocked).toBe(cb.tokensOut)
          expect(c0.creatorLocked).toBeLessThanOrEqual(MAX_SHARE)
          expect(c0.realAlgo).toBe(cb.next.realAlgo)
          expect(c0.tokenReserve).toBe(cb.next.tokenReserve)
          expect(n(h.f.liabilities.value)).toBe(LAUNCH_FEE + creatorBuy)
          // rounding favours the curve: x * y never drops below the starting product
          expect((P.virtualAlgo + c0.realAlgo) * c0.tokenReserve).toBeGreaterThanOrEqual(P.virtualAlgo * P.supply)
          h.expectBalanced()

          const wallets = deposits.map(() => h.account())
          deposits.forEach((d, i) => h.deposit(wallets[i], d))
          const total = deposits.reduce((s, d) => s + d, 0n)
          h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
          h.settle(wallets[0])
          const q = C.settleWindow(P, F, cb.next, total)
          const c1 = h.curve()
          expect(c1.windowTokens).toBe(q.tokensOut)
          expect(c1.realAlgo).toBe(q.next.realAlgo)
          expect(c1.tokenReserve).toBe(q.next.tokenReserve)
          expect((P.virtualAlgo + c1.realAlgo) * c1.tokenReserve).toBeGreaterThanOrEqual((P.virtualAlgo + c0.realAlgo) * c0.tokenReserve)
          // the window price is at least the creator's price
          expect(q.algoSpent * cb.tokensOut).toBeGreaterThanOrEqual(cb.algoSpent * q.tokensOut)
          let sum = 0n
          wallets.forEach((w, i) => {
            const got = h.claim(wallets[0], w)
            expect(got).toBe(C.windowShare(q, total, deposits[i]).tokens)
            expect(got).toBeLessThanOrEqual(MAX_SHARE)
            sum += got
          })
          expect(sum).toBeLessThanOrEqual(q.tokensOut)
          expect(h.curve().creatorLocked).toBe(cb.tokensOut)
          h.expectBalanced()
        },
      ),
      { numRuns: 60 },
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
    // the market table also decodes the events only qwoop-factory/2 emits (tests/qwoop_factory_v2.algo.test.ts)
    const v2Only = new Set(['WindowUnlocked', 'TokensClaimedVested'])
    const fromMarket = Object.fromEntries(
      Object.entries(M.FACTORY_EVENT_SPECS)
        .filter(([name]) => !v2Only.has(name))
        .map(([name, args]) => [name, args.map(([f, t]) => [f, t])]),
    )
    expect(fromMarket).toEqual(fromArc56)
  })

  it('match the ARC-56 spec of the compiled QwoopBuyback, and its TEAL logs the Poked selector', () => {
    const arc56 = JSON.parse(
      readFileSync(new URL('../smart_contracts/artifacts/qwoop_buyback/QwoopBuyback.arc56.json', import.meta.url), 'utf8'),
    ) as { events: { name: string; args: { name: string; type: string }[] }[] }
    const fromArc56 = Object.fromEntries(arc56.events.map((e) => [e.name, e.args.map((a) => [a.name, a.type])]))
    const fromMarket = Object.fromEntries(
      Object.entries(M.BUYBACK_EVENT_SPECS).map(([name, args]) => [name, args.map(([f, t]) => [f, t])]),
    )
    expect(fromMarket).toEqual(fromArc56)
    const teal = readFileSync(new URL('../smart_contracts/artifacts/qwoop_buyback/QwoopBuyback.approval.teal', import.meta.url), 'utf8')
    const selector = Buffer.from(M.eventSelector('Poked', M.BUYBACK_EVENT_SPECS.Poked.map(([, t]) => t))).toString('hex')
    expect(teal).toContain(`0x${selector}`)
  })

  it('use the selectors the compiled TEAL logs (the emulator encodes events differently, so bytes are checked here and on LocalNet)', () => {
    const teal = readFileSync(
      new URL('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.approval.teal', import.meta.url),
      'utf8',
    )
    for (const name of (Object.keys(M.FACTORY_EVENT_SPECS) as M.FactoryEventName[]).filter((x) => x !== 'WindowUnlocked' && x !== 'TokensClaimedVested')) {
      const selector = Buffer.from(M.eventSelector(name, M.FACTORY_EVENT_SPECS[name].map(([, t]) => t))).toString('hex')
      // pushbytes, or a bytecblock constant when the event is emitted from more than one place
      expect(teal).toContain(`0x${selector}`)
      expect(teal).toContain(`// method "${M.eventSignature(name)}"`)
    }
    // the creator's first buy, checked against the signature itself too
    expect(teal).toContain(`0x${selectorHex(CREATOR_BOUGHT)}`)
    expect(teal).toContain(`// method "${CREATOR_BOUGHT}"`)
  })
})
