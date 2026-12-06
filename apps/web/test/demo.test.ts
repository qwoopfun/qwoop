import * as C from '@qwoop/curve'
import { HolderBook, curvePrice } from '@qwoop/market'
import { describe, expect, it } from 'vitest'
import { DEMO_NOW, demoTokens } from '../lib/demo'
import { fmtAge, fmtBps, walletName } from '../lib/format'
import { tokenView } from '../lib/view'

const P = C.DEFAULT_PARAMS

describe('demo launches', () => {
  const tokens = demoTokens()

  it('are deterministic and newest first', () => {
    expect(tokens.length).toBeGreaterThanOrEqual(5)
    for (let i = 1; i < tokens.length; i++) expect(tokens[i - 1]!.launchTime).toBeGreaterThanOrEqual(tokens[i]!.launchTime)
    expect(demoTokens()).toBe(tokens)
    expect(tokens.every((t) => t.launchTime <= DEMO_NOW)).toBe(true)
  })

  it('replay through HolderBook without breaking a rule, and every sold token is held', () => {
    for (const t of tokens) {
      const book = new HolderBook(t.asset)
      let depositors = 0
      let last: { realAlgo: bigint; tokenReserve: bigint } | null = null
      for (const { event: e } of t.events) {
        book.apply(e, P.supply)
        if (e.name === 'Deposited' && e.walletTotal === e.amount) depositors++
        if (e.name === 'Traded' || e.name === 'WindowSettled' || e.name === 'CreatorBought') last = { realAlgo: e.realAlgo, tokenReserve: e.tokenReserve }
      }
      if (!book.settled) continue
      const held = [...book.snapshot().values()].reduce((s, v) => s + v, 0n) + book.creatorLocked
      // window shares are floored: less than one base unit of dust per depositor stays in the contract
      expect(book.sold - held).toBeGreaterThanOrEqual(0n)
      expect(book.sold - held).toBeLessThan(BigInt(depositors))
      // the curve never goes past its end
      expect(last!.tokenReserve).toBeGreaterThanOrEqual(C.graduationReserve(P))
    }
  })

  it("run the creator's first buy at launch, before the Window: at most 2%, locked, and never a Window deposit", () => {
    for (const t of tokens) {
      const evs = t.events.map((x) => x.event)
      expect(evs[0]!.name).toBe('Launched')
      const first = evs[1]!
      expect(first.name).toBe('CreatorBought')
      if (first.name !== 'CreatorBought' || evs[0]!.name !== 'Launched') continue
      expect(first.creator).toBe(t.creator)
      expect(first.algo).toBe(evs[0]!.creatorBuy)
      expect(first.tokens * 10_000n).toBeLessThanOrEqual(P.supply * C.WINDOW_WALLET_SHARE_BPS)
      // the creator never deposits, and no Window share is locked
      expect(evs.some((e) => e.name === 'Deposited' && e.depositor === t.creator)).toBe(false)
      expect(evs.some((e) => e.name === 'WindowClaimed' && e.locked)).toBe(false)
      const book = new HolderBook(t.asset)
      for (const e of evs) book.apply(e, P.supply)
      expect(book.creatorLocked).toBe(first.tokens)
      // every depositor pays more per token than the creator did
      for (const e of evs) if (e.name === 'WindowSettled') expect(e.algoSpent * first.tokens).toBeGreaterThan(first.algo * e.tokens)
    }
  })

  it('give each depositor in a window the same price, within rounding', () => {
    for (const t of tokens) {
      const claims = t.events.flatMap(({ event: e }) => (e.name === 'WindowClaimed' && e.tokens > 1_000_000n ? [e] : []))
      if (claims.length < 2) continue
      const prices = claims.map((c) => Number(c.deposit - c.refund) / Number(c.tokens))
      const lo = Math.min(...prices)
      const hi = Math.max(...prices)
      expect((hi - lo) / lo).toBeLessThan(1e-6)
    }
  })
})

describe('token views', () => {
  const views = demoTokens().map(tokenView)

  it('cover every stage the pages render', () => {
    expect(views.some((v) => v.stage === 'window')).toBe(true)
    expect(views.some((v) => v.stage === 'curve')).toBe(true)
  })

  it('price the last print at the curve spot price and keep counts whole', () => {
    for (const v of views) {
      if (v.stage === 'window') {
        // only the creator's first buy, made at launch before the Window
        expect(v.recentTrades.map((r) => [r.trader, r.side])).toEqual([[v.creator, 'buy']])
        expect(v.windowSecondsLeft).toBeGreaterThan(0)
        continue
      }
      const last = v.prints[v.prints.length - 1]!
      expect(last.price).toBeCloseTo(curvePrice(BigInt(v.curve.realAlgo), BigInt(v.curve.tokenReserve)), 15)
      for (const n of [v.holders, v.trades, v.progress, v.safety.score, v.windowDepositors]) expect(Number.isInteger(n)).toBe(true)
      expect(v.progress).toBeGreaterThanOrEqual(0)
      expect(v.progress).toBeLessThanOrEqual(100)
    }
  })

  it('serialise to JSON for client components (no bigint left)', () => {
    for (const v of views) expect(() => JSON.stringify(v)).not.toThrow()
  })
})

describe('format', () => {
  it('names wallets stably and formats ages and shares', () => {
    const a = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
    expect(walletName(a)).toBe(walletName(a))
    expect(walletName(a)).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+[A-Z][a-z]+$/)
    expect(fmtAge(59)).toBe('59s')
    expect(fmtAge(3_600 * 5)).toBe('5h')
    expect(fmtBps(705)).toBe('7.1%')
  })
})
