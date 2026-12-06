import { describe, expect, it } from 'vitest'
import { type FactoryEvent, HolderBook, HolderError, THRESHOLDS, safetyReport } from '../src/index.js'

const SUPPLY = 1_000_000_000_000_000n
const PCT = SUPPLY / 100n

const traded = (trader: string, isBuy: boolean, tokens: bigint, tokenReserve: bigint): FactoryEvent => ({
  name: 'Traded',
  asset: 7n,
  trader,
  isBuy,
  algo: 1n,
  tokens,
  feeCreator: 0n,
  feePlatform: 0n,
  feeLiquidity: 0n,
  realAlgo: 0n,
  tokenReserve,
})

const creatorBought = (creator: string, tokens: bigint, tokenReserve: bigint): FactoryEvent => ({
  name: 'CreatorBought',
  asset: 7n,
  creator,
  algo: 1n,
  tokens,
  feeCreator: 0n,
  feePlatform: 0n,
  feeLiquidity: 0n,
  realAlgo: 1n,
  tokenReserve,
})

describe('HolderBook', () => {
  it('follows the window, the claims, the buys and the sells (older factories: the creator in the window)', () => {
    const book = new HolderBook(7n)
    const events: FactoryEvent[] = [
      { name: 'Launched', launchId: 0n, asset: 7n, creator: 'CREATOR', creatorBuy: 5n, round: 1n },
      { name: 'Deposited', asset: 7n, depositor: 'CREATOR', amount: 5n, walletTotal: 5n, windowTotal: 5n },
      { name: 'Deposited', asset: 7n, depositor: 'A', amount: 5n, walletTotal: 5n, windowTotal: 10n },
      { name: 'Deposited', asset: 7n, depositor: 'A', amount: 5n, walletTotal: 10n, windowTotal: 15n },
      {
        name: 'WindowSettled',
        asset: 7n,
        deposits: 15n,
        algoSpent: 15n,
        tokens: 3n * PCT,
        refund: 0n,
        feeCreator: 0n,
        feePlatform: 0n,
        feeLiquidity: 0n,
        realAlgo: 15n,
        tokenReserve: SUPPLY - 3n * PCT,
      },
      { name: 'WindowClaimed', asset: 7n, holder: 'CREATOR', deposit: 5n, tokens: PCT, refund: 0n, locked: true },
      traded('B', true, PCT, SUPPLY - 4n * PCT),
      { name: 'WindowClaimed', asset: 7n, holder: 'A', deposit: 10n, tokens: 2n * PCT, refund: 0n, locked: false },
      traded('A', false, PCT / 2n, SUPPLY - 4n * PCT + PCT / 2n),
      traded('B', false, PCT, SUPPLY - 3n * PCT + PCT / 2n),
      { name: 'PlatformSwept', platform: 'P', amount: 1n },
      traded('Z', true, 1n, 1n), // another token's event is ignored below
    ]
    for (const e of events.slice(0, -1)) book.apply(e, SUPPLY)
    book.apply({ ...(events.at(-1) as FactoryEvent), asset: 8n } as FactoryEvent, SUPPLY)

    expect(book.creator).toBe('CREATOR')
    expect(book.creatorLocked).toBe(PCT)
    expect(book.balanceOf('CREATOR')).toBe(0n)
    expect(book.balanceOf('A')).toBe(2n * PCT - PCT / 2n)
    expect(book.balanceOf('B')).toBe(0n)
    expect(book.holderCount).toBe(1)
    expect(book.pendingDeposit('A')).toBe(0n)
    expect(book.sold).toBe(3n * PCT - PCT / 2n)
    expect(book.top()).toEqual([{ address: 'A', balance: 2n * PCT - PCT / 2n }])
    expect(book.balanceOf('Z')).toBe(0n)
  })

  it("locks the creator's first buy at launch (CreatorBought) until the claim after graduation", () => {
    const book = new HolderBook(7n)
    const events: FactoryEvent[] = [
      { name: 'Launched', launchId: 0n, asset: 7n, creator: 'CREATOR', creatorBuy: 5n, round: 1n },
      creatorBought('CREATOR', 2n * PCT, SUPPLY - 2n * PCT),
      { name: 'Deposited', asset: 7n, depositor: 'A', amount: 5n, walletTotal: 5n, windowTotal: 5n },
      {
        name: 'WindowSettled',
        asset: 7n,
        deposits: 5n,
        algoSpent: 5n,
        tokens: PCT,
        refund: 0n,
        feeCreator: 0n,
        feePlatform: 0n,
        feeLiquidity: 0n,
        realAlgo: 10n,
        tokenReserve: SUPPLY - 3n * PCT,
      },
      { name: 'WindowClaimed', asset: 7n, holder: 'A', deposit: 5n, tokens: PCT, refund: 0n, locked: false },
      traded('B', true, PCT, SUPPLY - 4n * PCT),
    ]
    book.apply(events[0]!, SUPPLY)
    book.apply(events[1]!, SUPPLY)
    expect(book.creator).toBe('CREATOR')
    expect(book.creatorLocked).toBe(2n * PCT)
    expect(book.sold).toBe(2n * PCT)
    expect(book.balanceOf('CREATOR')).toBe(0n)
    expect(book.pendingDeposit('CREATOR')).toBe(0n)
    for (const e of events.slice(2)) book.apply(e, SUPPLY)
    expect(book.creatorLocked).toBe(2n * PCT)
    expect(book.sold).toBe(4n * PCT)
    expect(book.top()).toEqual([
      { address: 'A', balance: PCT },
      { address: 'B', balance: PCT },
    ])
    // locked tokens are no free balance, but they count for the creator in the safety signals
    const r = safetyReport({ supply: SUPPLY, balances: book.snapshot(), creator: 'CREATOR', creatorLocked: book.creatorLocked, fundedBy: new Map(), creatorLaunches24h: 1 })
    expect(r.signals.find((s) => s.code === 'creator')).toEqual({ code: 'creator', value: 200, level: 'ok' })
    // graduation, then the creator claims: the locked tokens become a free balance
    book.apply({ name: 'CurveCompleted', asset: 7n, realAlgo: 1n, tokenReserve: SUPPLY - 4n * PCT, liquidityFund: 0n }, SUPPLY)
    book.apply({ name: 'Graduated', asset: 7n, pool: 'POOL', lpAsset: 9n, lpLocked: 1n, poolAlgo: 1n, poolTokens: 1n, lockedTokens: 1n, reward: 0n }, SUPPLY)
    book.apply({ name: 'TokensClaimed', asset: 7n, holder: 'CREATOR', amount: 2n * PCT }, SUPPLY)
    expect(book.creatorLocked).toBe(0n)
    expect(book.balanceOf('CREATOR')).toBe(2n * PCT)
  })

  it("sells the creator's locked first buy first when the exit of a stuck curve opens", () => {
    const book = new HolderBook(7n)
    book.apply({ name: 'Launched', launchId: 0n, asset: 7n, creator: 'CREATOR', creatorBuy: 5n, round: 1n }, SUPPLY)
    book.apply(creatorBought('CREATOR', PCT, SUPPLY - PCT), SUPPLY)
    book.apply(traded('CREATOR', true, PCT, SUPPLY - 2n * PCT), SUPPLY)
    book.apply({ name: 'CurveCompleted', asset: 7n, realAlgo: 5n, tokenReserve: SUPPLY - 2n * PCT, liquidityFund: 0n }, SUPPLY)
    book.apply(traded('CREATOR', false, PCT + PCT / 2n, SUPPLY - PCT / 2n), SUPPLY)
    expect(book.creatorLocked).toBe(0n)
    expect(book.balanceOf('CREATOR')).toBe(PCT / 2n)
  })

  it("takes the creator's locked window tokens first when the exit of a stuck curve opens", () => {
    const book = new HolderBook(7n)
    book.apply({ name: 'Launched', launchId: 0n, asset: 7n, creator: 'CREATOR', creatorBuy: 5n, round: 1n }, SUPPLY)
    book.apply({ name: 'Deposited', asset: 7n, depositor: 'CREATOR', amount: 5n, walletTotal: 5n, windowTotal: 5n }, SUPPLY)
    book.apply({ name: 'WindowSettled', asset: 7n, deposits: 5n, algoSpent: 5n, tokens: PCT, refund: 0n, feeCreator: 0n, feePlatform: 0n, feeLiquidity: 0n, realAlgo: 5n, tokenReserve: SUPPLY - PCT }, SUPPLY)
    book.apply({ name: 'WindowClaimed', asset: 7n, holder: 'CREATOR', deposit: 5n, tokens: PCT, refund: 0n, locked: true }, SUPPLY)
    book.apply(traded('CREATOR', true, PCT, SUPPLY - 2n * PCT), SUPPLY)
    book.apply({ name: 'CurveCompleted', asset: 7n, realAlgo: 5n, tokenReserve: SUPPLY - 2n * PCT, liquidityFund: 0n }, SUPPLY)
    book.apply(traded('CREATOR', false, PCT + PCT / 2n, SUPPLY - PCT / 2n), SUPPLY)
    expect(book.creatorLocked).toBe(0n)
    expect(book.balanceOf('CREATOR')).toBe(PCT / 2n)
  })

  it('rejects impossible histories', () => {
    const launched = new HolderBook(7n)
    launched.apply({ name: 'Launched', launchId: 0n, asset: 7n, creator: 'CREATOR', creatorBuy: 5n, round: 1n }, SUPPLY)
    expect(() => launched.apply(creatorBought('A', PCT, SUPPLY - PCT), SUPPLY)).toThrow(HolderError)
    const book = new HolderBook(7n)
    expect(() => book.apply(traded('A', false, 1n, SUPPLY), SUPPLY)).toThrow(HolderError)
    expect(() =>
      book.apply({ name: 'WindowClaimed', asset: 7n, holder: 'A', deposit: 1n, tokens: 1n, refund: 0n, locked: false }, SUPPLY),
    ).toThrow(/claim without deposit/)
  })
})

describe('safety signals', () => {
  const base = {
    supply: SUPPLY,
    creator: 'CREATOR',
    creatorLocked: 0n,
    fundedBy: new Map<string, string>(),
    creatorLaunches24h: 1,
  }

  it('is ok for a spread-out token', () => {
    const balances = new Map(Array.from({ length: 50 }, (_, i) => [`W${i}`, PCT / 10n] as [string, bigint]))
    const r = safetyReport({ ...base, balances })
    expect(r.level).toBe('ok')
    expect(r.score).toBe(100)
    expect(r.signals.find((s) => s.code === 'top10')?.value).toBe(100) // 10 x 0.1% = 1%
    expect(r.bundle).toBeNull()
  })

  it('finds the largest group of wallets funded from one source, creator lock included', () => {
    const balances = new Map<string, bigint>([
      ['A', 4n * PCT],
      ['B', 3n * PCT],
      ['C', 2n * PCT],
      ['D', 1n * PCT],
    ])
    const fundedBy = new Map([
      ['A', 'F1'],
      ['B', 'F2'],
      ['C', 'F2'],
      ['CREATOR', 'F2'],
      ['D', 'F3'],
    ])
    const r = safetyReport({ ...base, balances, fundedBy, creatorLocked: 2n * PCT })
    // F2: B 3% + C 2% + creator locked 2% = 7% -> caution; A alone is not a bundle
    expect(r.bundle).toEqual({ funder: 'F2', wallets: ['B', 'C', 'CREATOR'] })
    expect(r.signals.find((s) => s.code === 'bundle')).toEqual({ code: 'bundle', value: 700, level: 'caution' })
    expect(r.signals.find((s) => s.code === 'creator')).toEqual({ code: 'creator', value: 200, level: 'ok' })
  })

  it('warns at the thresholds and scores 100 - 10 per caution - 25 per warning', () => {
    const balances = new Map<string, bigint>([['WHALE', 41n * PCT], ['CREATOR', 6n * PCT]])
    const r = safetyReport({ ...base, balances, creatorLaunches24h: THRESHOLDS.serialLauncher[0] })
    expect(r.signals.map((s) => [s.code, s.level])).toEqual([
      ['bundle', 'ok'],
      ['top10', 'warning'],
      ['creator', 'caution'],
      ['serialLauncher', 'caution'],
    ])
    expect(r.level).toBe('warning')
    expect(r.score).toBe(100 - 25 - 10 - 10)
    expect(Number.isInteger(r.score)).toBe(true)
  })
})
