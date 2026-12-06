import { describe, expect, it } from 'vitest'
import { BIDI, RESERVED, cleanLabel, reservedMatch, skeleton, visualOrder, wildcardSkeleton } from '../src/reserved.js'

const REQUIRED = ['ALGO', 'USDC', 'USDT', 'goBTC', 'goETH', 'gALGO', 'xALGO', 'tALGO', 'mALGO', 'COOP', 'VEST', 'TINY', 'PACT', 'FOLKS', 'OPUL', 'DEFLY', 'PERA', 'AKTA', 'BALLSACK', 'ORA', 'NIKO', 'HAY', 'ALPHA', 'QWOOP']

describe('the reserved list', () => {
  it('holds every required ticker', () => {
    const tickers = RESERVED.map((e) => e.ticker)
    for (const t of REQUIRED) expect(tickers).toContain(t)
  })

  it('never lets two entries share a lookalike form, so a match always names one token', () => {
    const owner = new Map<string, string>()
    for (const e of RESERVED) {
      for (const k of [e.ticker, ...e.names].map(skeleton)) {
        const prev = owner.get(k)
        if (prev !== undefined) expect(prev).toBe(e.ticker)
        owner.set(k, e.ticker)
      }
    }
  })

  it('matches every listed ticker as itself', () => {
    for (const e of RESERVED) expect(reservedMatch(e.ticker, 'Some Frog')).toEqual({ ticker: e.ticker, reason: 'ticker' })
  })
})

describe('reservedMatch', () => {
  it('matches tickers in any case and with a leading $', () => {
    expect(reservedMatch('usdc', 'Frog')).toEqual({ ticker: 'USDC', reason: 'ticker' })
    expect(reservedMatch('GOBTC', 'Frog')).toEqual({ ticker: 'goBTC', reason: 'ticker' })
    expect(reservedMatch('$QWOOP', 'Frog')).toEqual({ ticker: 'QWOOP', reason: 'ticker' })
    expect(reservedMatch(' Algo ', 'Frog')).toEqual({ ticker: 'ALGO', reason: 'ticker' })
  })

  it('matches a ticker that spells out a listed name', () => {
    expect(reservedMatch('TINYMAN', 'Frog')).toEqual({ ticker: 'TINY', reason: 'ticker' })
    expect(reservedMatch('TETHER', 'Frog')).toEqual({ ticker: 'USDT', reason: 'ticker' })
  })

  it('matches names exactly, in any case and spacing', () => {
    expect(reservedMatch('FROG', 'USD Coin')).toEqual({ ticker: 'USDC', reason: 'name' })
    expect(reservedMatch('FROG', '  usd   coin ')).toEqual({ ticker: 'USDC', reason: 'name' })
    expect(reservedMatch('FROG', 'Algorand')).toEqual({ ticker: 'ALGO', reason: 'name' })
    expect(reservedMatch('FROG', 'qwoop')).toEqual({ ticker: 'QWOOP', reason: 'name' })
  })

  it('reads letter pairs that look like one letter: vv as w', () => {
    expect(reservedMatch('QVVOOP', 'Frog')?.ticker).toBe('QWOOP')
    expect(reservedMatch('FROG', 'Qvvoop')?.ticker).toBe('QWOOP')
    expect(reservedMatch('FROG', 'Corn Field')).toBeNull()
  })

  it('checks the ticker before the name', () => {
    expect(reservedMatch('USDT', 'USD Coin')).toEqual({ ticker: 'USDT', reason: 'ticker' })
  })

  it('catches confusable characters in tickers', () => {
    expect(reservedMatch('ALG0', 'Frog')).toEqual({ ticker: 'ALGO', reason: 'ticker-lookalike' })
    expect(reservedMatch('QW00P', 'Frog')).toEqual({ ticker: 'QWOOP', reason: 'ticker-lookalike' })
    expect(reservedMatch('T1NY', 'Frog')).toEqual({ ticker: 'TINY', reason: 'ticker-lookalike' })
    expect(reservedMatch('AIGO', 'Frog')).toEqual({ ticker: 'ALGO', reason: 'ticker-lookalike' })
    expect(reservedMatch('U5DC', 'Frog')).toEqual({ ticker: 'USDC', reason: 'ticker-lookalike' })
    expect(reservedMatch('U$DC', 'Frog')).toEqual({ ticker: 'USDC', reason: 'ticker-lookalike' })
    expect(reservedMatch('PERA1', 'Frog')).toBeNull()
  })

  it('catches one leading or trailing w, g or x only when the rest is listed', () => {
    expect(reservedMatch('wUSDC', 'Frog')).toEqual({ ticker: 'USDC', reason: 'ticker-lookalike' })
    expect(reservedMatch('USDCx', 'Frog')).toEqual({ ticker: 'USDC', reason: 'ticker-lookalike' })
    expect(reservedMatch('gUSDT', 'Frog')).toEqual({ ticker: 'USDT', reason: 'ticker-lookalike' })
    expect(reservedMatch('WALGO', 'Frog')).toEqual({ ticker: 'ALGO', reason: 'ticker-lookalike' })
    expect(reservedMatch('XALG0', 'Frog')).toEqual({ ticker: 'xALGO', reason: 'ticker-lookalike' })
    expect(reservedMatch('WETH', 'Frog')).toEqual({ ticker: 'ETH', reason: 'ticker-lookalike' })
    // the listed ones stay themselves, not the token they wrap
    expect(reservedMatch('GALGO', 'Frog')).toEqual({ ticker: 'gALGO', reason: 'ticker' })
    expect(reservedMatch('GORA', 'Frog')).toEqual({ ticker: 'GORA', reason: 'ticker' })
    // only one letter comes off, and only w/g/x
    expect(reservedMatch('WWUSDC', 'Frog')).toBeNull()
    expect(reservedMatch('ZUSDC', 'Frog')).toBeNull()
    expect(reservedMatch('WAGMI', 'Frog')).toBeNull()
    expect(reservedMatch('GOB', 'Frog')).toBeNull()
  })

  it('catches lookalike names: homoglyphs, accents, separators', () => {
    expect(reservedMatch('FROG', 'Аlgorand')).toEqual({ ticker: 'ALGO', reason: 'name-lookalike' }) // Cyrillic А
    expect(reservedMatch('FROG', 'Qwοοp')).toEqual({ ticker: 'QWOOP', reason: 'name-lookalike' }) // Greek ο
    expect(reservedMatch('FROG', 'Ténher')).toBeNull()
    expect(reservedMatch('FROG', 'Téther')).toEqual({ ticker: 'USDT', reason: 'name-lookalike' })
    expect(reservedMatch('FROG', 'U.S.D. Coin')).toEqual({ ticker: 'USDC', reason: 'name-lookalike' })
    expect(reservedMatch('FROG', 'Tinyrnan')).toBeNull()
    expect(reservedMatch('FROG', 'Tiny-man')).toEqual({ ticker: 'TINY', reason: 'name-lookalike' })
  })

  it('leaves ordinary tokens alone', () => {
    expect(reservedMatch('FROG', 'Slow Neon Frog')).toBeNull()
    expect(reservedMatch('MCAT', 'Moon Cat')).toBeNull()
    expect(reservedMatch('COO', 'Algo Pigeon')).toBeNull()
    expect(reservedMatch('PNDA', 'Pera Panda')).toBeNull()
    expect(reservedMatch('ALGOFROG', 'Algo Frog')).toBeNull()
    // a plain word that is also a ticker is not a lookalike as a name
    expect(reservedMatch('SHELL', 'Tiny')).toBeNull()
    expect(reservedMatch('SHELL', 'Vest')).toBeNull()
  })

  it('catches tickers and names that only look like a listed one on screen', () => {
    const marked = (ticker: string, name: string) => reservedMatch(ticker, name)?.ticker ?? null
    // a right-to-left override: stored backwards, shown as $QWOOP / Qwoop / USDC / USD Coin
    expect(marked('‮POOWQ', 'Frog')).toBe('QWOOP')
    expect(marked('FROG', '‮poowQ')).toBe('QWOOP')
    expect(marked('‮CDSU', 'Frog')).toBe('USDC')
    expect(marked('FROG', '‮nioC DSU')).toBe('USDC')
    // letters no table folds: Armenian O, a slashed O, Cherokee W, Lisu P, small capital O
    expect(marked('QWՕՕP', 'Frog')).toBe('QWOOP')
    expect(marked('QWØØP', 'Frog')).toBe('QWOOP')
    expect(marked('QᏔOOP', 'Frog')).toBe('QWOOP')
    expect(marked('QWOOꓑ', 'Frog')).toBe('QWOOP')
    expect(marked('QWᴏᴏP', 'Frog')).toBe('QWOOP')
    // a name that spells out Qwoop
    expect(marked('FROG', 'Qwoop Official')).toBe('QWOOP')
    expect(marked('FROG', 'Official QWOOP')).toBe('QWOOP')
    // invisible characters inside a name do not hide it
    expect(reservedMatch('FROG', 'Qw​oop')).toEqual({ ticker: 'QWOOP', reason: 'name' })
    // the existing reasons, no new one
    expect(reservedMatch('QWՕՕP', 'Frog')?.reason).toBe('ticker-lookalike')
    expect(reservedMatch('FROG', 'Qwoop Official')?.reason).toBe('name-lookalike')
    // the real thing and ordinary tokens stay as they were
    expect(reservedMatch('QWOOP', 'Qwoop')).toEqual({ ticker: 'QWOOP', reason: 'ticker' })
    expect(reservedMatch('FROG', 'Slow Neon Frog')).toBeNull()
    expect(reservedMatch('FROG', 'Frog')).toBeNull()
    // a wildcard needs two written-out letters that agree
    expect(reservedMatch('ՕՕՕՕՕ', 'Frog')).toBeNull()
  })

  it('reads a right-to-left override in the order it shows, and cleans labels for display', () => {
    expect(visualOrder('‮POOWQ')).toBe('QWOOP')
    expect(visualOrder('ab‮dc‬ef')).toBe('abcdef')
    expect(visualOrder('plain')).toBe('plain')
    expect(BIDI.test('‮POOWQ')).toBe(true)
    expect(BIDI.test('QWOOP')).toBe(false)
    expect(cleanLabel('‮POOWQ')).toBe('POOWQ')
    expect(cleanLabel('Qw​o­o﻿p⁠')).toBe('Qwoop')
    // emoji joiners stay
    expect(cleanLabel('\u{1F468}‍\u{1F469}')).toBe('\u{1F468}‍\u{1F469}')
    expect(wildcardSkeleton('QWՕՕP')).toBe('qw??p')
  })

  it('handles empty and missing input', () => {
    expect(reservedMatch('', '')).toBeNull()
    expect(reservedMatch(null, undefined)).toBeNull()
    expect(reservedMatch('$', ' ')).toBeNull()
    expect(reservedMatch(undefined, 'USD Coin')).toEqual({ ticker: 'USDC', reason: 'name' })
  })
})
