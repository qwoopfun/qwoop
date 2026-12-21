import { Application as appRef, Bytes, Global, TransactionType, Uint64 } from '@algorandfoundation/algorand-typescript'
import type { Account, Application, Asset, uint64 } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import * as C from '@qwoop/curve'
import * as M from '@qwoop/market'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { QwoopFactoryV2 } from '../smart_contracts/qwoop_factory_v2/contract.algo'
import { emulatorEvent, isqrt } from './helpers'

/**
 * Offline tests for QwoopFactoryV2 (`qwoop-factory/2`): factory 1.1 with vested window shares.
 * The curve, fees, window, graduation and exit are the 1.1 code (tests/qwoop_factory.algo.test.ts
 * covers them); here every test is about the vesting and the paths it touches:
 *  - 25% of a window share unlocks at the settlement, the rest linearly over 48 h (C.windowVested);
 *  - sells and ASA claims take only what unlocked, minus what already left; repeated claims add up
 *    to the share exactly, never more;
 *  - the deposit box keeps the share until its last token leaves, then its MBR comes back;
 *  - the tokens of unreleased shares stay covered: graduation never spends them.
 * After every call the money invariant holds (ALGO in - ALGO out = liabilities + MBR held), and
 * the token invariant: tokens still in the app >= curve reserve + balances + creator's locked
 * tokens + unreleased window shares.
 * The token metadata (ARC-89 registry on): launch with the hash lock and the deposit, publish,
 * abandon, and the ARC-62 circulating supply ("token metadata" below; LocalNet runs the real registry).
 */

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const LAUNCH_ROUND = 1_000n
const CAP = C.windowWalletCap(P, F)
const MIN = C.MIN_WINDOW_DEPOSIT
const VEST = C.WINDOW_VEST_SECONDS
const EXIT = C.EXIT_DELAY_SECONDS
const T0 = 1_800_000_000n
const REWARD = 2_000_000n
/** MBR of the factory's metadata boxes ("m" + launch id, then "a" + ASA id; uint64 value). */
const META_BOX_MBR = 2_500n + 400n * (1n + 8n + 8n)
/** MBR of the ARC-89 registry box for a body of `size` bytes (8-byte key, 51-byte header). */
const arc89Mbr = (size: bigint) => 2_500n + 400n * (8n + 51n + size)

const ctx = new TestExecutionContext()
const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())
const at = (t: bigint) => ctx.ledger.patchGlobalData({ latestTimestamp: Uint64(t) })

function closeScope(): void {
  if (ctx.txn.hasActiveGroup) ctx.txn.createScope([]).execute(() => undefined)
}
function rejects(fn: () => unknown, re?: RegExp): void {
  expect(fn).toThrow(re)
  closeScope()
}

class Harness {
  readonly f: QwoopFactoryV2
  readonly app: Application
  readonly creator: Account
  readonly vault: Application
  readonly tinyman: Application
  cash = 0n
  /** Tokens the app sent out (ASA transfers), to check what it still holds. */
  tokensOut = 0n
  readonly holders: Account[] = []
  asset!: Asset
  lid!: uint64
  payouts: { receiver: Account; amount: bigint }[] = []
  axfers: { asset: bigint; receiver: Account; amount: bigint }[] = []
  graduated = 0n
  pool?: Account
  /** The ARC-89 registry (an empty app here: the emulator records the inner calls, it runs no code). */
  readonly registry?: Application
  /** This app's metadata boxes held (pending deposit, then the asset index): each holds metadataBoxMbr. */
  metaBoxes = 0n

  constructor(opts: { registry?: boolean } = {}) {
    this.creator = ctx.any.account()
    this.vault = ctx.any.application()
    this.tinyman = ctx.any.application()
    if (opts.registry) this.registry = ctx.any.application()
    this.f = ctx.contract.create(QwoopFactoryV2)
    this.f.createApplication(ctx.any.account(), this.vault, this.tinyman, ctx.any.application(), ctx.any.account(), ctx.any.account(), this.registry ?? appRef(0))
    this.app = ctx.ledger.getApplicationForContract(this.f)
    ctx.ledger.patchAccountData(this.app.address, { account: { balance: Uint64(10n ** 18n), minBalance: Uint64(0) } })
    this.holders.push(this.creator)
  }

  /** ARC-28 events of the app call of the last group (its ABI return log left out). */
  get logs(): Uint8Array[] {
    const t = ctx.txn.lastGroup.transactions.find((x) => x.type === TransactionType.ApplicationCall) as unknown as {
      appLogs: { asUint8Array(): Uint8Array }[]
    }
    const isReturn = (l: Uint8Array) => Buffer.from(l.subarray(0, 4)).toString('hex') === '151f7c75'
    return t.appLogs.map((l) => l.asUint8Array()).filter((l) => !isReturn(l))
  }

  /**
   * The events `name` among the last call's logs. The emulator hashes its own signature for the
   * selector (the real selectors are checked against the TEAL below and on LocalNet), so they are
   * told apart by their encoded size, distinct for every event these calls emit.
   */
  events(name: M.FactoryEventName): Uint8Array[] {
    const size = (t: string) => (t === 'address' ? 32 : t === 'bool' ? 1 : 8)
    const len = 4 + (M.FACTORY_EVENT_SPECS[name] as readonly (readonly [string, string])[]).reduce((s, [, t]) => s + size(t), 0)
    return this.logs.filter((l) => l.length === len)
  }

  get boxMbr(): bigint {
    return n(this.f.holderBoxMbr())
  }
  get depositMbr(): bigint {
    return n(this.f.depositBoxMbr())
  }

  account(): Account {
    const a = ctx.any.account()
    this.holders.push(a)
    return a
  }

  round(r: bigint): void {
    ctx.ledger.patchGlobalData({ round: Uint64(r) })
  }

  call<T>(sender: Account, amountIn: bigint, fn: () => T): T {
    ctx.defaultSender = sender
    const groupsBefore = ctx.txn.groups.length
    const result = fn()
    expect(ctx.txn.groups.length).toBe(groupsBefore + 1)
    this.payouts = []
    this.axfers = []
    for (const g of ctx.txn.lastGroup.itxnGroups) {
      for (const t of g.itxns) {
        if (t.type === TransactionType.Payment) {
          const p = t as unknown as { receiver: Account; amount: unknown }
          this.payouts.push({ receiver: p.receiver, amount: n(p.amount) })
        } else if (t.type === TransactionType.AssetTransfer) {
          const x = t as unknown as { xferAsset: Asset; assetReceiver: Account; assetAmount: unknown }
          this.axfers.push({ asset: n(x.xferAsset.id), receiver: x.assetReceiver, amount: n(x.assetAmount) })
        }
      }
    }
    this.cash += amountIn
    this.cash -= this.payouts.reduce((s, p) => s + p.amount, 0n)
    if (this.asset !== undefined) {
      this.tokensOut += this.axfers.filter((x) => x.asset === n(this.asset.id)).reduce((s, x) => s + x.amount, 0n)
    }
    return result
  }

  pay(sender: Account, amount: bigint) {
    return ctx.any.txn.payment({ sender, receiver: this.app.address, amount: Uint64(amount) })
  }

  /** With the registry on, `metadataSize` sets the deposit paid on top (metadataDeposit of that size). */
  launch(creatorBuy = 0n, metadataSize = 300n): Asset {
    this.round(LAUNCH_ROUND)
    this.lid = Uint64(n(this.f.launches.value))
    const deposit = this.registry ? n(this.f.metadataDeposit(Uint64(metadataSize))) : 0n
    const cost = n(this.f.launchCost(Uint64(creatorBuy))) + deposit
    const id = this.call(this.creator, cost, () =>
      this.f.launch(this.pay(this.creator, cost), 'Test', 'TST', 'ipfs://x', ctx.any.bytes(32), Uint64(creatorBuy)),
    )
    if (this.registry) this.metaBoxes++
    this.asset = ctx.ledger.getAsset(id)
    return this.asset
  }

  deposit(who: Account, amount: bigint): bigint {
    const first = n(this.f.depositOf(this.lid, who)) === 0n
    const paid = amount + (first ? this.depositMbr : 0n)
    return n(this.call(who, paid, () => this.f.deposit(this.pay(who, paid), this.lid)))
  }

  buy(who: Account, algoIn: bigint, minOut = 0n): bigint {
    // a window share never makes a balance box: a depositor pays for one on the first buy too
    const paid = algoIn + (n(this.f.balanceOf(this.lid, who)) > 0n ? 0n : this.boxMbr)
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

  claimTokens(by: Account, holder: Account): bigint {
    return n(this.call(by, 0n, () => this.f.claimTokens(this.lid, holder)))
  }

  optIn(who: Account): void {
    ctx.ledger.updateAssetHolding(who, this.asset, Uint64(0))
  }

  vesting(who: Account) {
    const v = this.f.vestingOf(this.lid, who)
    return {
      deposit: n(v.deposit),
      share: n(v.share),
      refundDue: n(v.refundDue),
      vested: n(v.vested),
      released: n(v.released),
      available: n(v.available),
      vestStart: n(v.vestStart),
      vestEnd: n(v.vestEnd),
      opened: Boolean(v.opened.valueOf()),
    }
  }

  curve() {
    const c = this.f.getCurve(this.lid)
    return {
      realAlgo: n(c.realAlgo),
      tokenReserve: n(c.tokenReserve),
      liquidityFund: n(c.liquidityFund),
      creatorLocked: n(c.creatorLocked),
      windowDeposits: n(c.windowDeposits),
      windowTokens: n(c.windowTokens),
      windowRefund: n(c.windowRefund),
      windowClaimed: n(c.windowClaimed),
      windowReleased: n(c.windowReleased),
      settledAt: n(c.settledAt),
      completedAt: n(c.completedAt),
      settled: Boolean(c.settled.valueOf()),
      completed: Boolean(c.completed.valueOf()),
      graduated: Boolean(c.graduated.valueOf()),
    }
  }

  /** Fills the curve through the window at T0 (130 capped wallets overshoot it): complete at the settlement. */
  fillByWindow(creatorBuy = 0n): Account[] {
    this.launch(creatorBuy)
    const wallets = Array.from({ length: 130 }, () => this.account())
    for (const w of wallets) this.deposit(w, CAP)
    this.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    at(T0)
    this.settle(wallets[0])
    return wallets
  }

  bootstrapPool(): { pool: Account; lp: Asset } {
    this.pool ??= ctx.any.account({ address: this.f.poolAddress(this.lid).bytes as never, optedApplications: [this.tinyman] })
    const pool = this.pool
    const lp = ctx.any.asset()
    ctx.ledger.setLocalState(this.tinyman, pool, 'asset_1_id', Uint64(n(this.asset.id)))
    ctx.ledger.setLocalState(this.tinyman, pool, 'asset_2_id', Uint64(0n))
    ctx.ledger.setLocalState(this.tinyman, pool, 'issued_pool_tokens', Uint64(0n))
    ctx.ledger.setLocalState(this.tinyman, pool, 'pool_token_asset_id', Uint64(n(lp.id)))
    return { pool, lp }
  }

  /** Graduates the complete curve as `by` (Tinyman played by the ledger, as in the 1.1 tests). */
  graduateNow(by: Account, afterExit = false): void {
    const { pool, lp } = this.bootstrapPool()
    const c = this.curve()
    const g = C.graduationSplit(P, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, c.liquidityFund, { afterExit })
    expect(g.reward).toBe(c.liquidityFund < REWARD ? c.liquidityFund : REWARD)
    ctx.ledger.updateAssetHolding(this.app.address, lp, Uint64(isqrt(g.poolTokens * g.poolAlgo) - 1000n))
    const cost = n(this.f.graduationCost(this.lid))
    this.call(by, cost, () => this.f.graduate(this.pay(by, cost), this.lid, pool))
    this.graduated++
    // graduation sends exactly the curve's reserve (pool + BurnVault), never a window token
    expect(this.axfers.reduce((s, x) => s + x.amount, 0n)).toBe(c.tokenReserve)
  }

  /** cash = liabilities + every MBR the app holds; tokens held cover everything owed in tokens. */
  expectBalanced(): void {
    let mbr = 0n
    let owedTokens = 0n
    for (const h of this.holders) {
      if (n(this.f.depositOf(this.lid, h)) > 0n) {
        mbr += this.depositMbr
        const v = this.vesting(h)
        owedTokens += v.share - v.released
        expect(v.released).toBeLessThanOrEqual(v.vested)
        expect(v.vested).toBeLessThanOrEqual(v.share)
      }
      const b = n(this.f.balanceOf(this.lid, h))
      if (b > 0n) mbr += this.boxMbr
      owedTokens += b
    }
    const launches = n(this.f.launches.value)
    mbr += launches * (n(Global.assetCreateMinBalance) + n(this.f.curveBoxMbr())) + this.graduated * n(Global.assetOptInMinBalance)
    mbr += this.metaBoxes * META_BOX_MBR
    expect(this.cash).toBe(n(this.f.liabilities.value) + mbr)
    const c = this.curve()
    expect(c.windowReleased).toBeLessThanOrEqual(c.windowTokens)
    const held = P.supply - this.tokensOut
    expect(held).toBeGreaterThanOrEqual(c.tokenReserve + c.creatorLocked + owedTokens)
  }
}

afterEach(() => ctx.reset())

/** A small window (two depositors, nobody completes the curve), settled at T0. */
function smallWindow(deposits: bigint[] = [100_000_000n, 20_000_000n]) {
  const h = new Harness()
  h.launch()
  const wallets = deposits.map(() => h.account())
  deposits.forEach((d, i) => h.deposit(wallets[i], d))
  const total = deposits.reduce((s, d) => s + d, 0n)
  h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
  at(T0)
  h.settle(wallets[0])
  const q = C.settleWindow(P, F, C.initialState(P), total)
  const shares = deposits.map((d) => C.windowShare(q, total, d).tokens)
  return { h, wallets, q, total, shares }
}

// -------------------------------------------------------------------------------------------- identity

describe('version and immutability', () => {
  const dir = '../smart_contracts/artifacts/qwoop_factory_v2/'
  it('names its version qwoop-factory/2', () => {
    expect(new Harness().f.version()).toBe('qwoop-factory/2')
  })

  it('has no update, no delete and no rekey or close field, like 1.1', () => {
    const arc56 = JSON.parse(readFileSync(new URL(`${dir}QwoopFactoryV2.arc56.json`, import.meta.url), 'utf8')) as {
      bareActions: { create: string[]; call: string[] }
      methods: { name: string; actions: { create: string[]; call: string[] } }[]
    }
    const actions = [...arc56.bareActions.create, ...arc56.bareActions.call, ...arc56.methods.flatMap((m) => [...m.actions.create, ...m.actions.call])]
    expect(actions.filter((a) => a === 'UpdateApplication' || a === 'DeleteApplication')).toEqual([])
    const teal = readFileSync(new URL(`${dir}QwoopFactoryV2.approval.teal`, import.meta.url), 'utf8')
    for (const field of ['RekeyTo', 'CloseRemainderTo', 'AssetCloseTo']) expect(teal).not.toContain(`itxn_field ${field}`)
    // 1.1's four inner groups, and publishMetadata's (the registry box MBR with arc89_create_metadata)
    expect((teal.match(/^\s*itxn_next\b/gm) ?? []).length).toBe(5)
  })

  it('keeps every 1.1 method signature except the ones vesting and token metadata add', () => {
    const read = (p: string) =>
      (JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')) as { methods: { name: string; args: { type: string }[]; returns: { type: string } }[] }).methods.map(
        (m) => `${m.name}(${m.args.map((a) => a.type).join(',')})${m.returns.type}`,
      )
    const v1 = read('../smart_contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json')
    const v2 = read(`${dir}QwoopFactoryV2.arc56.json`)
    // getCurve returns the longer CurveData tuple and createApplication takes the metadata registry;
    // every other 1.1 call (launch included) is byte-for-byte the same
    const same = (s: string) => !s.startsWith('getCurve(') && !s.startsWith('createApplication(')
    expect(v1.filter(same).every((s) => v2.includes(s))).toBe(true)
    expect(v2.filter((s) => !v1.includes(s)).map((s) => s.split('(')[0]).sort()).toEqual([
      'abandonMetadata',
      'arc62_get_circulating_supply',
      'createApplication',
      'depositBoxMbr',
      'getCurve',
      'metadataDeposit',
      'metadataPending',
      'publishMetadata',
      'vestingOf',
    ])
    expect(v2).toContain('createApplication(address,uint64,uint64,uint64,address,address,uint64)void')
    expect(v2).toContain('arc62_get_circulating_supply(uint64)uint64')
  })
})

// -------------------------------------------------------------------------------------------- deposits

describe('the deposit box', () => {
  it('costs the MBR of a 17-byte share box on the first deposit, and the 1.1 rules otherwise', () => {
    const h = new Harness()
    h.launch()
    expect(h.depositMbr).toBe(2_500n + 400n * (1n + 8n + 32n + 17n))
    expect(h.boxMbr).toBe(2_500n + 400n * (1n + 8n + 32n + 8n))
    const a = h.account()
    rejects(() => h.call(a, h.depositMbr, () => h.f.deposit(h.pay(a, h.depositMbr), h.lid)), /payment must cover the deposit box/)
    rejects(() => h.deposit(a, MIN - 1n), /deposit below minimum/)
    expect(h.deposit(a, CAP - MIN)).toBe(CAP - MIN)
    expect(h.deposit(a, MIN)).toBe(CAP)
    rejects(() => h.deposit(a, 1n + MIN), /window wallet cap/)
    rejects(() => h.deposit(h.creator, MIN), /the creator buys at launch/)
    expect(h.vesting(a)).toMatchObject({ deposit: CAP, share: 0n, vested: 0n, available: 0n, vestStart: 0n })
    h.expectBalanced()
  })
})

// -------------------------------------------------------------------------------------------- vesting on the curve

describe('vesting before graduation: sells take only what unlocked', () => {
  it('starts the clock at the settlement and reports the share, 25% unlocked, and the end', () => {
    const { h, wallets, shares } = smallWindow()
    const c = h.curve()
    expect(c.settledAt).toBe(T0)
    const v = h.vesting(wallets[0])
    expect(v).toEqual({
      deposit: 100_000_000n,
      share: shares[0],
      refundDue: 0n,
      vested: C.windowVested(shares[0], T0, T0),
      released: 0n,
      // not opened yet: nothing can leave before the share is opened (the first sell opens it)
      available: 0n,
      vestStart: T0,
      vestEnd: T0 + VEST,
      opened: false,
    })
    expect(v.vested).toBe((shares[0] * 2_500n) / 10_000n)
  })

  it('opens a share once with claimWindow: the whole share in WindowClaimed, no balance box, nothing sent', () => {
    const { h, wallets, shares } = smallWindow()
    const [a] = wallets
    expect(h.claim(a, a)).toBe(shares[0])
    expect(h.payouts).toEqual([]) // no refund (no overshoot), no MBR: the box stays for the vesting
    const [log] = h.events('WindowClaimed')
    // the emulator writes the fields in alphabetical order: asset, deposit, holder, locked, refund, tokens
    expect(log[4 + 8 + 8 + 32]).toBe(0) // locked: false
    expect(Buffer.from(log).readBigUInt64BE(4 + 8 + 8 + 32 + 1 + 8)).toBe(shares[0]) // the whole share
    expect(h.events('WindowUnlocked')).toEqual([])
    expect(n(h.f.balanceOf(h.lid, a))).toBe(0n)
    rejects(() => h.claim(a, a), /already claimed/)
    expect(h.vesting(a).available).toBe((shares[0] * 2_500n) / 10_000n)
    h.expectBalanced()
  })

  it('sells 25% at the settlement, half the rest at 24 h, everything at 48 h, then gives the box MBR back', () => {
    const { h, wallets, shares } = smallWindow()
    const [a] = wallets
    const share = shares[0]
    const instant = (share * 2_500n) / 10_000n

    rejects(() => h.sell(a, instant + 1n), /insufficient balance/)
    h.sell(a, instant)
    expect(h.vesting(a)).toMatchObject({ released: instant, available: 0n })
    expect(h.curve().windowReleased).toBe(instant)
    rejects(() => h.sell(a, 1n), /no balance/)
    h.expectBalanced()

    at(T0 + 1n)
    const oneSec = C.windowVested(share, T0, T0 + 1n) - instant
    expect(h.vesting(a).available).toBe(oneSec)

    at(T0 + VEST / 2n)
    const half = C.windowVested(share, T0, T0 + VEST / 2n) - instant
    expect(half).toBe((share - instant) / 2n)
    rejects(() => h.sell(a, half + 1n), /insufficient balance/)
    h.sell(a, half)
    h.expectBalanced()

    at(T0 + VEST - 1n)
    const almost = C.windowVested(share, T0, T0 + VEST - 1n) - instant - half
    expect(h.vesting(a).available).toBe(almost)
    expect(instant + half + almost).toBeLessThan(share)

    at(T0 + VEST)
    const rest = share - instant - half
    expect(h.vesting(a).available).toBe(rest)
    const out = h.sell(a, rest)
    // the last token of the share: the deposit box goes and its MBR comes back with the ALGO
    expect(h.payouts).toEqual([{ receiver: a, amount: out + h.depositMbr }])
    expect(n(h.f.depositOf(h.lid, a))).toBe(0n)
    expect(h.vesting(a).share).toBe(0n)
    expect(h.curve().windowReleased).toBe(share)
    rejects(() => h.sell(a, 1n), /no balance/)
    h.expectBalanced()
  })

  it('keeps a depositor’s curve buys apart: the box is paid, the share keeps vesting, sells take the share first', () => {
    const { h, wallets, shares } = smallWindow()
    const [a] = wallets
    const instant = (shares[0] * 2_500n) / 10_000n
    const got = h.buy(a, 5_000_000n)
    expect(n(h.f.balanceOf(h.lid, a))).toBe(got)
    expect(h.vesting(a)).toMatchObject({ share: shares[0], released: 0n, available: instant })
    h.expectBalanced()
    // all that may leave now: the unlocked window part plus the curve buy, nothing of the locked 75%
    rejects(() => h.sell(a, instant + got + 1n), /insufficient balance/)
    h.sell(a, instant + 1n)
    expect(h.vesting(a).released).toBe(instant)
    expect(n(h.f.balanceOf(h.lid, a))).toBe(got - 1n)
    const out = h.sell(a, got - 1n)
    // the balance box went with its last token, the deposit box stays for the 75%
    expect(h.payouts).toEqual([{ receiver: a, amount: out + h.boxMbr }])
    expect(n(h.f.balanceOf(h.lid, a))).toBe(0n)
    expect(n(h.f.depositOf(h.lid, a))).toBe(100_000_000n)
    h.expectBalanced()
  })

  it('logs WindowUnlocked with the amount, the total released and the share', () => {
    const { h, wallets, shares } = smallWindow()
    const [, b] = wallets
    const instant = (shares[1] * 2_500n) / 10_000n
    h.sell(b, instant)
    const [log] = h.events('WindowUnlocked')
    const e = emulatorEvent(log, { asset: 'u64', holder: 'address', amount: 'u64', released: 'u64', share: 'u64' })
    expect(e).toMatchObject({ asset: n(h.asset.id), amount: instant, released: instant, share: shares[1] })
    expect(h.events('WindowClaimed')).toHaveLength(1) // the sell opened the share first
  })

  it('a wallet that never deposited gets nothing from the window', () => {
    const { h } = smallWindow()
    const x = h.account()
    rejects(() => h.claim(x, x), /no deposit/)
    rejects(() => h.sell(x, 1n), /no balance/)
    expect(h.vesting(x).share).toBe(0n)
  })

  it('lets a tiny deposit next to capped ones vest the same way (floors included)', () => {
    const { h, wallets, shares } = smallWindow([MIN, CAP, CAP, CAP])
    const [tiny] = wallets
    h.claim(tiny, tiny)
    for (const t of [0n, 1n, 3_600n, VEST - 1n, VEST]) {
      at(T0 + t)
      expect(h.vesting(tiny).vested).toBe(C.windowVested(shares[0], T0, T0 + t))
    }
    h.sell(tiny, shares[0])
    expect(n(h.f.depositOf(h.lid, tiny))).toBe(0n)
    h.expectBalanced()
  })
})

// -------------------------------------------------------------------------------------------- graduation

describe('vesting after graduation: repeated ASA claims', () => {
  it('fast fill (the $QWOOP case): at graduation only ~25% can leave, the rest over 48 h, exactly the share in total', () => {
    const h = new Harness()
    const wallets = h.fillByWindow(CAP)
    const c = h.curve()
    expect(c.completed).toBe(true)
    expect(c.completedAt).toBe(T0)
    at(T0 + 180n) // graduated 3 minutes later
    h.graduateNow(wallets[0])
    h.expectBalanced()

    const [a, b] = wallets
    h.optIn(a)
    const share = h.vesting(a).share
    expect(share).toBeGreaterThan(0n)
    // the first claim opens the share (refund) and sends what unlocked in 3 minutes
    const first = h.claimTokens(b, a)
    expect(first).toBe(C.windowVested(share, T0, T0 + 180n))
    expect(first).toBeLessThan((share * 2_600n) / 10_000n)
    expect(h.axfers).toEqual([{ asset: n(h.asset.id), receiver: a, amount: first }])
    expect(h.payouts.every((p) => p.receiver === a)).toBe(true)
    const [log] = h.events('TokensClaimedVested')
    expect(emulatorEvent(log, { asset: 'u64', holder: 'address', amount: 'u64', vesting: 'u64' })).toMatchObject({ amount: first, vesting: share - first })
    rejects(() => h.claimTokens(b, a), /nothing to claim/)
    h.expectBalanced()

    let total = first
    for (const t of [3_600n, 86_400n, VEST - 1n]) {
      at(T0 + t)
      const got = h.claimTokens(a, a)
      expect(total + got).toBe(C.windowVested(share, T0, T0 + t))
      total += got
      h.expectBalanced()
    }
    at(T0 + VEST + 5n)
    const last = h.claimTokens(a, a)
    total += last
    expect(total).toBe(share)
    // the last claim also pays back the deposit box
    expect(h.payouts).toEqual([{ receiver: a, amount: h.depositMbr }])
    expect(n(h.f.depositOf(h.lid, a))).toBe(0n)
    rejects(() => h.claimTokens(a, a), /nothing to claim/)
    h.expectBalanced()
  })

  it('sends the creator’s locked first buy in full at graduation, and a depositor’s share only as it unlocks', () => {
    const h = new Harness()
    const wallets = h.fillByWindow(CAP)
    h.graduateNow(wallets[0])
    h.optIn(h.creator)
    expect(h.claimTokens(wallets[1], h.creator)).toBe(C.quoteCreatorBuy(P, F, CAP).tokensOut)
    h.optIn(wallets[2])
    const share = h.vesting(wallets[2]).share
    expect(h.claimTokens(wallets[2], wallets[2])).toBe(C.windowVested(share, T0, T0))
    expect(h.vesting(wallets[2])).toMatchObject({ share, released: (share * 2_500n) / 10_000n, available: 0n, opened: true })
    h.expectBalanced()
  })

  it('a claim by a wallet with no deposit, no balance and no lock is refused; a claim for someone else pays only them', () => {
    const h = new Harness()
    const wallets = h.fillByWindow()
    h.graduateNow(wallets[0])
    const x = h.account()
    h.optIn(x)
    rejects(() => h.claimTokens(x, x), /nothing to claim/)
    rejects(() => h.claimTokens(x, wallets[3]), /holder not opted in/)
    h.optIn(wallets[3])
    const got = h.claimTokens(x, wallets[3])
    expect(h.axfers).toEqual([{ asset: n(h.asset.id), receiver: wallets[3], amount: got }])
    expect(h.payouts.every((p) => p.receiver === wallets[3])).toBe(true)
  })

  it('counts what was sold on the curve before graduation (claims racing the completion)', () => {
    const { h, wallets, shares } = smallWindow([CAP, CAP])
    const [a, b] = wallets
    at(T0 + 3_600n)
    // a sells everything unlocked in the first hour, then a whale completes the curve
    const unlocked1h = C.windowVested(shares[0], T0, T0 + 3_600n)
    h.sell(a, unlocked1h)
    const whale = h.account()
    h.buy(whale, 100_000_000_000n)
    expect(h.curve().completed).toBe(true)
    at(T0 + 7_200n)
    h.graduateNow(b)
    h.optIn(a)
    // at 2 h, a may take only what unlocked between 1 h and 2 h
    expect(h.claimTokens(a, a)).toBe(C.windowVested(shares[0], T0, T0 + 7_200n) - unlocked1h)
    // b never touched the share: the first claim sends all that unlocked in 2 h
    h.optIn(b)
    expect(h.claimTokens(b, b)).toBe(C.windowVested(shares[1], T0, T0 + 7_200n))
    rejects(() => h.sell(b, 1n), /curve complete/)
    at(T0 + VEST)
    h.claimTokens(a, a)
    h.claimTokens(b, b)
    expect(h.curve().windowReleased).toBe(shares[0] + shares[1])
    h.expectBalanced()
  })

  it('books the refund dust as platform fees when the last share is opened after graduation, as 1.1 did', () => {
    const h = new Harness()
    const wallets = h.fillByWindow()
    h.graduateNow(wallets[0])
    const feesBefore = n(h.f.platformFees.value)
    for (const w of wallets) {
      h.optIn(w)
      h.claimTokens(w, w)
    }
    const c = h.curve()
    expect(c.windowClaimed).toBe(c.windowDeposits)
    const dust = c.windowRefund - n(h.f.getCurve(h.lid).windowRefundPaid)
    expect(n(h.f.platformFees.value) - feesBefore).toBe(dust)
    h.expectBalanced()
  })
})

// -------------------------------------------------------------------------------------------- the 30-day exit

describe('the way out if graduation never comes, with vesting', () => {
  it('opens after 30 days, when every share has long unlocked: depositors and the creator sell everything', () => {
    const h = new Harness()
    const wallets = h.fillByWindow(CAP)
    const [a, b] = wallets
    const shareB = h.vesting(b).share
    // before the exit: a complete curve, no sells, whatever unlocked
    at(T0 + VEST)
    rejects(() => h.sell(a, 1n), /curve complete/)
    at(T0 + EXIT)
    const share = h.vesting(a).share
    expect(h.sell(a, share)).toBeGreaterThan(0n)
    expect(n(h.f.depositOf(h.lid, a))).toBe(0n)
    // the creator's locked tokens go first, then nothing else (the creator has no window share)
    const locked = h.curve().creatorLocked
    expect(h.sell(h.creator, locked)).toBeGreaterThan(0n)
    rejects(() => h.sell(h.creator, 1n), /no balance/)
    h.expectBalanced()
    // graduation still works with what is left, and b's share is still covered
    h.graduateNow(b, true)
    h.optIn(b)
    expect(h.claimTokens(b, b)).toBe(shareB)
    expect(n(h.f.depositOf(h.lid, b))).toBe(0n)
    h.expectBalanced()
  })
})

// -------------------------------------------------------------------------------------------- properties

describe('properties (random deposits, sells and claim times)', () => {
  it('never lets a depositor take more than unlocked, never more than the share, and pays every share exactly', () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant('wait' as const), secs: fc.bigInt({ min: 0n, max: 40_000n }) }),
      fc.record({ kind: fc.constant('sell' as const), who: fc.nat(5), part: fc.integer({ min: 1, max: 100 }) }),
      fc.record({ kind: fc.constant('buy' as const), who: fc.nat(5), algo: fc.bigInt({ min: 200_000n, max: 2_000_000_000n }) }),
      fc.record({ kind: fc.constant('claim' as const), who: fc.nat(5) }),
    )
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: MIN, max: CAP }), { minLength: 1, maxLength: 6 }),
        fc.array(step, { maxLength: 16 }),
        fc.boolean(),
        (deposits, steps, finishOnCurve) => {
          ctx.reset()
          const h = new Harness()
          h.launch()
          const wallets = deposits.map(() => h.account())
          deposits.forEach((d, i) => h.deposit(wallets[i], d))
          const total = deposits.reduce((s, d) => s + d, 0n)
          h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
          at(T0)
          h.settle(wallets[0])
          const q = C.settleWindow(P, F, C.initialState(P), total)
          const shares = deposits.map((d) => C.windowShare(q, total, d).tokens)
          expect(shares.reduce((s, x) => s + x, 0n)).toBeLessThanOrEqual(q.tokensOut)
          let now = T0
          const out = shares.map(() => 0n) // window tokens that left each wallet
          const check = () => {
            const c = h.curve()
            let released = 0n
            wallets.forEach((w, i) => {
              const v = h.vesting(w)
              const vested = C.windowVested(shares[i], T0, now)
              if (v.share > 0n) {
                expect(v.share).toBe(shares[i])
                expect(v.vested).toBe(vested)
                expect(v.released).toBe(out[i])
              } else {
                // the box is gone: the whole share left
                expect(out[i]).toBe(shares[i])
              }
              expect(out[i]).toBeLessThanOrEqual(vested)
              expect(vested).toBeLessThanOrEqual(shares[i])
              released += out[i]
            })
            expect(c.windowReleased).toBe(released)
            expect(released).toBeLessThanOrEqual(c.windowTokens)
            h.expectBalanced()
          }

          for (const s of steps) {
            if (h.curve().completed) break
            if (s.kind === 'wait') {
              now += s.secs
              at(now)
            } else if (s.who < wallets.length) {
              const w = wallets[s.who]
              if (s.kind === 'buy') {
                h.buy(w, s.algo)
              } else if (s.kind === 'claim') {
                if (n(h.f.depositOf(h.lid, w)) > 0n && !h.vesting(w).opened) {
                  expect(h.claim(w, w)).toBe(shares[s.who])
                } else {
                  rejects(() => h.claim(w, w), /already claimed|no deposit/)
                }
              } else {
                const v = h.vesting(w)
                // before the share is opened, the sell opens it and the 25% is there
                const avail = v.share === 0n ? 0n : C.windowVested(shares[s.who], T0, now) - out[s.who]
                const bal = n(h.f.balanceOf(h.lid, w))
                const amount = ((avail + bal) * BigInt(s.part)) / 100n
                if (amount === 0n) continue
                // one more than allowed is always refused
                rejects(() => h.sell(w, avail + bal + 1n), /insufficient balance|reserve underflow|sell exceeds/)
                try {
                  h.sell(w, amount)
                } catch {
                  closeScope()
                  continue
                }
                out[s.who] += amount < avail ? amount : avail
              }
            }
            check()
          }

          // the end: complete the curve, graduate, and claim everything left at random later times
          if (!h.curve().completed) {
            if (!finishOnCurve) return
            h.buy(h.account(), 100_000_000_000n)
          }
          h.graduateNow(h.account())
          for (const [i, w] of wallets.entries()) {
            h.optIn(w)
            if (n(h.f.depositOf(h.lid, w)) === 0n && n(h.f.balanceOf(h.lid, w)) === 0n) continue
            const bal = n(h.f.balanceOf(h.lid, w))
            // a wallet that already sold all it had unlocked, with nothing more vested since: the claim is refused
            const v = h.vesting(w)
            if (bal === 0n && v.share > 0n && C.windowVested(shares[i], T0, now) === out[i]) {
              rejects(() => h.claimTokens(w, w), /nothing to claim/)
              continue
            }
            const got = h.claimTokens(w, w)
            out[i] += got - bal
            check()
          }
          now = T0 + VEST + 1n
          at(now)
          for (const [i, w] of wallets.entries()) {
            if (n(h.f.depositOf(h.lid, w)) === 0n) continue
            out[i] += h.claimTokens(w, w)
          }
          check()
          wallets.forEach((_, i) => expect(out[i]).toBe(shares[i]))
          expect(h.curve().windowReleased).toBe(shares.reduce((s, x) => s + x, 0n))
        },
      ),
      {
        numRuns: 150,
        // found by CI on 7 Dec (seed -1505958470): one deposit sells all of its unlocked 25%, then graduation at once
        examples: [[[100_000n], [{ kind: 'sell', who: 0, part: 100 }], true]],
      },
    )
  }, 600_000)
})

// -------------------------------------------------------------------------------------------- token metadata

describe('token metadata (ARC-89 registry on; LocalNet runs the real registry)', () => {
  const GRACE = 1_300n
  const role = (a: Account) => Buffer.from((a.bytes as unknown as { asUint8Array(): Uint8Array }).asUint8Array()).toString('hex')
  /** The roles the last group's inner AssetConfig sets (the emulator does not apply it to the ledger). */
  const innerRoles = () => {
    const cfg = ctx.txn.lastGroup.itxnGroups.flatMap((g) => g.itxns).filter((t) => t.type === TransactionType.AssetConfig)
    expect(cfg).toHaveLength(1)
    const c = cfg[0] as unknown as { configAsset: Asset; manager: Account; reserve: Account; freeze: Account; clawback: Account }
    return { asset: n(c.configAsset.id), manager: role(c.manager), reserve: role(c.reserve), freeze: role(c.freeze), clawback: role(c.clawback) }
  }
  const zero = role(Global.zeroAddress)
  /** The inner app calls of the last group, with their app id and arguments. */
  const innerAppCalls = () =>
    ctx.txn.lastGroup.itxnGroups.flatMap((g) =>
      g.itxns
        .filter((t) => t.type === TransactionType.ApplicationCall)
        .map((t) => {
          const c = t as unknown as { appId: Application; numAppArgs: unknown; appArgs(i: uint64): { asUint8Array(): Uint8Array } }
          return { appId: n(c.appId.id), args: Array.from({ length: Number(n(c.numAppArgs)) }, (_, i) => Buffer.from(c.appArgs(Uint64(i)).asUint8Array())) }
        }),
    )
  const publish = (h: Harness, by: Account, body: Uint8Array) => n(h.call(by, 0n, () => h.f.publishMetadata(h.lid, Bytes(body))))
  const body = (size: number) => new Uint8Array(size).fill(0x7b)

  it('with the registry off, launches exactly as before: every role empty, no deposit, nothing to publish', () => {
    const h = new Harness()
    const a = h.launch()
    for (const r of [a.manager, a.reserve, a.freeze, a.clawback]) expect(role(r)).toBe(zero)
    expect(n(h.f.metadataPending(h.lid))).toBe(0n)
    rejects(() => publish(h, h.creator, body(10)), /no metadata registry/)
    rejects(() => h.call(h.creator, 0n, () => h.f.abandonMetadata(h.lid)), /no metadata pending/)
    rejects(() => h.f.arc62_get_circulating_supply(a.id), /unknown token/)
    h.expectBalanced()
  })

  it('with it on, launch needs the hash lock and a deposit within bounds, and keeps manager and reserve', () => {
    const h = new Harness({ registry: true })
    h.round(LAUNCH_ROUND)
    const base = n(h.f.launchCost(Uint64(0)))
    expect(n(h.f.metadataDeposit(Uint64(300)))).toBe(META_BOX_MBR + arc89Mbr(300n))
    rejects(() => h.f.metadataDeposit(Uint64(0)), /metadata size/)
    rejects(() => h.f.metadataDeposit(Uint64(2_001)), /metadata size/)
    const go = (paid: bigint, hash = ctx.any.bytes(32)) =>
      h.call(h.creator, paid, () => h.f.launch(h.pay(h.creator, paid), 'Test', 'TST', 'algorand://x', hash, Uint64(0)))
    const dep = (size: bigint) => n(h.f.metadataDeposit(Uint64(size)))
    rejects(() => go(base + dep(300n), new Uint8Array(32) as never), /metadata hash required/)
    rejects(() => go(base), /wrong launch payment/)
    rejects(() => go(base + dep(1n) - 1n), /wrong launch payment/)
    rejects(() => go(base + dep(2_000n) + 1n), /metadata deposit above the largest body/)
    h.cash = 0n
    const a = h.launch(0n, 300n)
    expect(role(a.manager)).toBe(role(h.app.address))
    expect(role(a.reserve)).toBe(role(h.app.address))
    expect(role(a.freeze)).toBe(zero)
    expect(role(a.clawback)).toBe(zero)
    // the box's own MBR is minimum balance; the registry part is owed
    expect(n(h.f.metadataPending(h.lid))).toBe(arc89Mbr(300n))
    h.expectBalanced()
  })

  it('publish: anyone, the registry gets exactly the box MBR and the committed flags, the manager goes, the reserve stays', () => {
    const h = new Harness({ registry: true })
    h.launch(0n, 400n)
    const feesBefore = n(h.f.getCurve(h.lid).creatorFees)
    const stranger = h.account()
    // a smaller body than the deposit: the difference goes to the creator's fees
    expect(publish(h, stranger, body(300))).toBe(n(h.asset.id))
    expect(h.payouts).toEqual([{ receiver: h.registry!.address, amount: arc89Mbr(300n) }])
    const calls = innerAppCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0].appId).toBe(n(h.registry!.id))
    const [sel, asset, rev, irr, size, payload] = calls[0].args
    expect(sel.toString('hex')).toBe('78407831') // arc89_create_metadata(uint64,byte,byte,uint16,byte[],pay)(uint8,uint64)
    expect(asset.readBigUInt64BE()).toBe(n(h.asset.id))
    expect(rev.toString('hex')).toBe('02') // ARC-62
    expect(irr.toString('hex')).toBe('82') // native + immutable, never ARC-3 (which would skip the hash check)
    expect(size.readUInt16BE()).toBe(300)
    expect(payload.readUInt16BE()).toBe(300)
    expect(payload.subarray(2)).toEqual(Buffer.from(body(300)))
    expect(innerRoles()).toEqual({ asset: n(h.asset.id), manager: zero, reserve: role(h.app.address), freeze: zero, clawback: zero })
    expect(n(h.f.metadataPending(h.lid))).toBe(0n)
    expect(n(h.f.getCurve(h.lid).creatorFees) - feesBefore).toBe(arc89Mbr(400n) - arc89Mbr(300n))
    h.expectBalanced()
    // once only, whoever tries
    rejects(() => publish(h, h.creator, body(300)), /no metadata pending/)
    rejects(() => h.call(stranger, 0n, () => h.f.abandonMetadata(h.lid)), /no metadata pending/)
  })

  it('publish refuses a body the deposit cannot pay for, an empty one and one over the cap', () => {
    const h = new Harness({ registry: true })
    h.launch(0n, 300n)
    rejects(() => publish(h, h.creator, body(301)), /metadata deposit too small/)
    rejects(() => publish(h, h.creator, body(0)), /metadata size/)
    const big = new Harness({ registry: true })
    big.launch(0n, 2_000n)
    rejects(() => publish(big, big.creator, body(2_001)), /metadata size/)
    expect(publish(big, big.creator, body(2_000))).toBe(n(big.asset.id))
    big.expectBalanced()
  })

  it('abandon: only after the grace rounds, clears the manager, and the whole deposit goes to the creator', () => {
    const h = new Harness({ registry: true })
    h.launch(0n, 300n)
    const stranger = h.account()
    h.round(LAUNCH_ROUND + GRACE - 1n)
    rejects(() => h.call(stranger, 0n, () => h.f.abandonMetadata(h.lid)), /metadata grace period/)
    h.round(LAUNCH_ROUND + GRACE)
    h.call(stranger, 0n, () => h.f.abandonMetadata(h.lid))
    h.metaBoxes--
    expect(h.payouts).toEqual([])
    expect(innerRoles()).toEqual({ asset: n(h.asset.id), manager: zero, reserve: role(h.app.address), freeze: zero, clawback: zero })
    expect(n(h.f.getCurve(h.lid).creatorFees)).toBe(arc89Mbr(300n) + META_BOX_MBR)
    h.expectBalanced()
    rejects(() => publish(h, h.creator, body(300)), /no metadata pending/)
    // the creator takes it out like any fee
    h.call(stranger, 0n, () => h.f.claimCreatorFees(h.lid))
    expect(h.payouts).toEqual([{ receiver: h.creator, amount: arc89Mbr(300n) + META_BOX_MBR }])
    h.expectBalanced()
  })

  it('publish still works after the grace rounds while nobody abandoned', () => {
    const h = new Harness({ registry: true })
    h.launch(0n, 300n)
    h.round(LAUNCH_ROUND + GRACE * 10n)
    expect(publish(h, h.account(), body(300))).toBe(n(h.asset.id))
    h.expectBalanced()
  })

  it('ARC-62: total less the curve, the locked first buy and the vesting window', () => {
    const h = new Harness({ registry: true })
    const buy = 50_000_000n
    h.launch(buy, 300n)
    const id = h.asset.id
    const supply = () => n(h.f.arc62_get_circulating_supply(id))
    rejects(() => h.f.arc62_get_circulating_supply(id), /unknown token/)
    publish(h, h.creator, body(300))
    // everything is on the curve or locked: nothing circulates
    expect(supply()).toBe(0n)
    const w = h.account()
    h.deposit(w, 100_000_000n)
    h.round(LAUNCH_ROUND + C.WINDOW_ROUNDS)
    at(T0)
    h.settle(w)
    const c = h.curve()
    expect(supply()).toBe(C.windowVested(c.windowTokens, T0, T0))
    at(T0 + VEST / 2n)
    expect(supply()).toBe(C.windowVested(c.windowTokens, T0, T0 + VEST / 2n))
    at(T0 + VEST)
    expect(supply()).toBe(c.windowTokens)
    const b = h.account()
    const got = h.buy(b, 200_000_000n)
    expect(supply()).toBe(c.windowTokens + got)
    expect(supply()).toBe(P.supply - h.curve().tokenReserve - h.curve().creatorLocked)
    // an ASA that does not exist answers 0 (ARC-62): on LocalNet, the emulator throws on an unknown asset
  })

  it('ARC-62 after graduation: the locked first buy counts, the BurnVault does not', () => {
    const h = new Harness({ registry: true })
    h.fillByWindow(MIN)
    publish(h, h.creator, body(300))
    at(T0 + VEST)
    h.graduateNow(h.account())
    const c = h.curve()
    expect(c.graduated).toBe(true)
    const burned = 123_456_789n
    ctx.ledger.updateAssetHolding(h.vault.address, h.asset, Uint64(burned))
    expect(n(h.f.arc62_get_circulating_supply(h.asset.id))).toBe(P.supply - burned)
  })
})

// -------------------------------------------------------------------------------------------- events

describe('events, decoded with @qwoop/market', () => {
  it('are all in the market specs, with the same fields (old events keep their signatures)', () => {
    const arc56 = JSON.parse(
      readFileSync(new URL('../smart_contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.arc56.json', import.meta.url), 'utf8'),
    ) as { events: { name: string; args: { name: string; type: string }[] }[] }
    for (const e of arc56.events) {
      const spec = M.FACTORY_EVENT_SPECS[e.name as M.FactoryEventName]
      expect(spec, e.name).toBeDefined()
      expect(spec.map(([f, t]) => [f, t])).toEqual(e.args.map((a) => [a.name, a.type]))
    }
    // v2 adds two events and stops emitting TokensClaimed (TokensClaimedVested says what still vests)
    const names = arc56.events.map((e) => e.name)
    expect(names).toContain('WindowUnlocked')
    expect(names).toContain('TokensClaimedVested')
    expect(names).not.toContain('TokensClaimed')
  })

  it('use the selectors the compiled TEAL logs', () => {
    const teal = readFileSync(new URL('../smart_contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.approval.teal', import.meta.url), 'utf8')
    for (const name of ['WindowClaimed', 'WindowUnlocked', 'TokensClaimedVested', 'Traded', 'WindowSettled'] as M.FactoryEventName[]) {
      const selector = Buffer.from(M.eventSelector(name, M.FACTORY_EVENT_SPECS[name].map(([, t]) => t))).toString('hex')
      expect(teal).toContain(`0x${selector}`)
      expect(teal).toContain(`// method "${M.eventSignature(name)}"`)
    }
  })
})
