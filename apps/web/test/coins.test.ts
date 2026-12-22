import * as C from '@qwoop/curve'
import { describe, expect, it } from 'vitest'
import { activeEntry } from '../lib/nav'
import type { LaunchSummary } from '../lib/api'
import { INTERVALS, type CoinRow, algoToBond, columnHref, columnValue, coinsHref, demoCoinRow, liveCoinRow, nextToBond, parseAlgo, parseCoinsQuery, quickBuyBlocked, sortByColumn, splitQuiet, tabRows } from '../lib/coins'
import { demoTokens } from '../lib/demo'
import { tokenView } from '../lib/view'

const q = (s: string) => {
  const p = new URLSearchParams(s)
  return parseCoinsQuery((k) => p.get(k))
}

describe('the coins page URL', () => {
  it('keeps a search in the URL, trimmed and capped, and leaves it out when empty', () => {
    const q = parseCoinsQuery((k) => ({ q: '  floop ', sort: 'new' })[k] ?? null)
    expect(q.q).toBe('floop')
    expect(coinsHref(q)).toBe('/coins?sort=new&q=floop')
    expect(parseCoinsQuery((k) => (k === 'q' ? 'x'.repeat(80) : null)).q).toHaveLength(64)
    expect(parseCoinsQuery(() => null)).not.toHaveProperty('q')
    expect(coinsHref({ ...q, q: '' })).toBe('/coins?sort=new')
  })
  it('reads tab, interval and layout, with defaults for anything unknown', () => {
    expect(q('')).toEqual({ tab: 'trending', iv: '24h', view: 'table', by: null, dir: 'desc' })
    expect(q('sort=window&iv=5m&view=grid')).toEqual({ tab: 'window', iv: '5m', view: 'grid', by: null, dir: 'desc' })
    expect(q('sort=__proto__&iv=2m&view=list&by=__proto__&dir=up')).toEqual({ tab: 'trending', iv: '24h', view: 'table', by: null, dir: 'desc' })
  })

  it('writes back only what differs from the defaults', () => {
    expect(coinsHref({ tab: 'trending', iv: '24h', view: 'table' })).toBe('/coins')
    const href = coinsHref({ tab: 'lasttrade', iv: '1h', view: 'grid' })
    expect(href).toBe('/coins?sort=lasttrade&iv=1h&view=grid')
    expect(q(href.split('?')[1]!)).toEqual({ tab: 'lasttrade', iv: '1h', view: 'grid', by: null, dir: 'desc' })
  })

  it('keeps a column sort, writing the direction only when it is not the first one', () => {
    expect(q('by=vol')).toMatchObject({ by: 'vol', dir: 'desc' })
    expect(q('by=age')).toMatchObject({ by: 'age', dir: 'asc' })
    expect(q('by=age&dir=desc')).toMatchObject({ by: 'age', dir: 'desc' })
    const base = q('iv=1h')
    // first click: the column's first direction; second click on it: flipped; another column: its first again
    const one = columnHref(base, 'mc')
    expect(one).toBe('/coins?iv=1h&by=mc')
    const two = columnHref(q(one.split('?')[1]!), 'mc')
    expect(two).toBe('/coins?iv=1h&by=mc&dir=asc')
    expect(columnHref(q(two.split('?')[1]!), 'mc')).toBe('/coins?iv=1h&by=mc')
    expect(columnHref(q(two.split('?')[1]!), 'age')).toBe('/coins?iv=1h&by=age')
  })
})

describe('the quick buy amount', () => {
  it('takes positive ALGO with up to 6 decimals, up to 100,000', () => {
    expect(parseAlgo('10')).toBe(10_000_000n)
    expect(parseAlgo(' 0.5 ')).toBe(500_000n)
    expect(parseAlgo('.25')).toBe(250_000n)
    expect(parseAlgo('1.000001')).toBe(1_000_001n)
    for (const bad of ['', '.', '0', '0.0', '-1', '1e3', '1.0000001', 'abc', '100000.01']) expect(parseAlgo(bad)).toBeNull()
    expect(parseAlgo('100000')).toBe(100_000_000_000n)
  })
})

describe('demo coin rows', () => {
  const tokens = demoTokens()

  it('match the token page: 24h and 1h volume, and grow with the interval', () => {
    for (const d of tokens) {
      const t = tokenView(d)
      const r = demoCoinRow(d, '24h')
      expect(r.stats!['24h'].volume).toBeCloseTo(t.volume24h, 6)
      expect(r.stats!['1h'].volume).toBeCloseTo(t.volumes.h1, 6)
      expect(r.stats!['5m'].volume).toBeCloseTo(t.volumes.m5, 6)
      for (let i = 1; i < INTERVALS.length; i++) {
        const [a, b] = [r.stats![INTERVALS[i - 1]!], r.stats![INTERVALS[i]!]]
        expect(a.volume).toBeLessThanOrEqual(b.volume + 1e-9)
        expect(a.txns).toBeLessThanOrEqual(b.txns)
        expect(a.traders).toBeLessThanOrEqual(b.traders)
      }
      // the 24h change is the token page's 24h change
      if (t.stage !== 'window') expect(r.stats!['24h'].changePct).toBeCloseTo(t.change24h, 6)
    }
  })

  it('give a launch in its Window no sparkline and no ATH, and the others an ATH at or above the cap', () => {
    for (const d of tokens) {
      for (const iv of INTERVALS) {
        const r = demoCoinRow(d, iv)
        if (r.status === 'window') {
          expect(r.spark).toEqual([])
          expect(r.ath).toBeNull()
        } else {
          expect(r.ath!).toBeGreaterThanOrEqual(r.t.marketCap)
          // the sparkline ends at the price now and starts where the change is measured from
          expect(r.spark.at(-1)).toBeCloseTo(r.t.price, 12)
          expect((r.spark.at(-1)! / r.spark[0]! - 1) * 100).toBeCloseTo(r.stats![iv].changePct, 6)
        }
      }
    }
  })

  it('sort on a column inside a tab, rows without a number last either way', () => {
    const rows = tokens.map((d) => demoCoinRow(d, '1h'))
    for (const col of ['mc', 'chg', 'ath', 'age', 'vol', 'trd', 'txn'] as const) {
      for (const dir of ['asc', 'desc'] as const) {
        const out = sortByColumn(rows, col, dir, '1h')
        expect(out).toHaveLength(rows.length)
        const vals = out.map((r) => columnValue(r, col, '1h'))
        const firstNull = vals.indexOf(null)
        if (firstNull >= 0) expect(vals.slice(firstNull).every((v) => v === null)).toBe(true)
        const nums = vals.filter((v): v is number => v !== null)
        for (let i = 1; i < nums.length; i++) expect(dir === 'asc' ? nums[i]! >= nums[i - 1]! : nums[i]! <= nums[i - 1]!).toBe(true)
      }
    }
    // a launch in its Window has no change and no txns: it goes last on those
    const w = rows.filter((r) => r.status === 'window')
    if (w.length > 0) expect(sortByColumn(rows, 'chg', 'asc', '1h').slice(-w.length).every((r) => r.status === 'window')).toBe(true)
    // no column: the tab's order, untouched
    expect(sortByColumn(rows, null, 'desc', '1h')).toEqual(rows)
  })

  it('sort and filter per tab', () => {
    const rows = tokens.map((d) => demoCoinRow(d, '1h'))
    expect(tabRows(rows, 'window', '1h').every((r) => r.status === 'window')).toBe(true)
    expect(tabRows(rows, 'window', '1h').length).toBeGreaterThan(0)
    expect(tabRows(rows, 'graduating', '1h').every((r) => r.status === 'curve')).toBe(true)
    const top = tabRows(rows, 'top', '1h')
    for (let i = 1; i < top.length; i++) expect(top[i - 1]!.t.marketCap).toBeGreaterThanOrEqual(top[i]!.t.marketCap)
    const trending = tabRows(rows, 'trending', '1h')
    for (let i = 1; i < trending.length; i++) expect(trending[i - 1]!.stats!['1h'].volume).toBeGreaterThanOrEqual(trending[i]!.stats!['1h'].volume)
    expect(tabRows(rows, 'lasttrade', '1h').every((r) => r.lastTradeAt !== null)).toBe(true)
  })
})

describe('quick buy rules', () => {
  const rows = demoTokens().map((d) => demoCoinRow(d, '24h'))
  const curve = rows.find((r) => r.status === 'curve')!
  const win = rows.find((r) => r.status === 'window')!

  it('needs an amount, and stops on a graduating launch', () => {
    expect(quickBuyBlocked(curve, null)).toMatch(/amount/)
    expect(quickBuyBlocked(curve, 10_000_000n)).toBeNull()
    expect(quickBuyBlocked({ ...curve, status: 'completed' }, 10_000_000n)).toMatch(/Graduating/)
  })

  it('keeps a Window deposit inside the minimum and the wallet cap, and stops when it closes', () => {
    const cap = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
    expect(quickBuyBlocked(win, C.MIN_WINDOW_DEPOSIT)).toBeNull()
    expect(quickBuyBlocked(win, cap + 1n)).toMatch(/cap/)
    if (C.MIN_WINDOW_DEPOSIT > 1n) expect(quickBuyBlocked(win, C.MIN_WINDOW_DEPOSIT - 1n)).toMatch(/at least/)
    expect(quickBuyBlocked({ ...win, t: { ...win.t, windowSecondsLeft: 0 } }, 10_000_000n)).toMatch(/closing/)
  })
})

describe('live coin rows', () => {
  const base: LaunchSummary = {
    factoryAppId: '1002', launchId: '7', assetId: '1001', name: 'Live One', ticker: 'LIVE', url: '', creator: 'A'.repeat(58), status: 'curve', launchedAt: 1_700_000_000, launchRound: '100', windowEndsRound: '110',
    price: '0.0002', marketCap: '200000', progressBps: 2_500, realAlgo: '1000000000', tokenReserve: '800000000000000', volume: '0', volume24h: '5000000', volume1h: '1000000', change24hBps: 1_000,
    trades: 3, holders: 2, windowTotal: '0', windowDepositors: 0, lastTradeAt: 1_700_000_500, creatorFees: '0', liquidityFund: '0', poolAddress: null, graduatedRound: null,
    spark: ['0.00019', '0.00021'],
  }

  it('reads the per-interval numbers and the ATH, and starts the sparkline at the interval base', () => {
    const r = liveCoinRow({
      ...base,
      sparkInterval: '1h',
      athMarketCap: '250000',
      stats: { '5m': { changeBps: 0, volume: '0', traders: 0, txns: 0 }, '1h': { changeBps: 2_500, volume: '1000000', traders: 1, txns: 2 }, '6h': { changeBps: 2_500, volume: '3000000', traders: 2, txns: 3 }, '24h': { changeBps: 1_000, volume: '5000000', traders: 2, txns: 3 } },
    }, 120n)
    expect(r.launch).toEqual({ factoryAppId: '1002', launchId: '7' })
    expect(r.ath).toBe(250_000)
    expect(r.stats!['1h']).toEqual({ changePct: 25, volume: 1, traders: 1, txns: 2 })
    expect(r.spark).toHaveLength(4)
    expect(r.spark[0]).toBeCloseTo(0.0002 / 1.25, 12)
    expect(r.spark.at(-1)).toBe(0.0002)
  })

  it('still draws from an API without the coins fields (no stats, no ATH)', () => {
    const r = liveCoinRow(base, 120n)
    expect(r.stats).toBeNull()
    expect(r.ath).toBeNull()
    expect(r.spark[0]).toBeCloseTo(0.0002 / 1.1, 12)
  })
})

describe('the main navigation', () => {
  it('marks the page the visitor is on', () => {
    expect(activeEntry('/', '')).toBe('home')
    expect(activeEntry('/', '#leaderboard')).toBe('leaderboard')
    expect(activeEntry('/leaderboard', '')).toBe('leaderboard')
    expect(activeEntry('/coins', '')).toBe('coins')
    expect(activeEntry('/launch', '')).toBe('launch')
    expect(activeEntry('/me', '')).toBe('me')
    expect(activeEntry('/stats', '')).toBe('stats')
    expect(activeEntry('/t/123', '')).toBeNull()
    expect(activeEntry('/coinsx', '')).toBeNull()
  })
})

describe('next to bond', () => {
  const base = demoCoinRow(demoTokens()[0]!, '24h')
  const row = (o: { asset: string; ticker?: string; name?: string; status?: CoinRow['status']; real: bigint }): CoinRow => {
    const progress = Number((o.real * 100n) / C.DEFAULT_PARAMS.targetAlgo)
    return { ...base, status: o.status ?? 'curve', t: { ...base.t, asset: o.asset, ticker: o.ticker ?? `T${o.asset}`, name: o.name ?? `Token ${o.asset}`, progress, curve: { realAlgo: o.real.toString(), tokenReserve: '1' } } }
  }

  it('is the coin on its curve with the most ALGO in it, from 10% of the target', () => {
    expect(nextToBond([])).toBeNull()
    // under 10% (4,000 ALGO of 40,000): nothing is close yet
    expect(nextToBond([row({ asset: '1', real: 3_999_000_000n })])).toBeNull()
    const derby = row({ asset: '2', real: 12_966_000_000n })
    const poq = row({ asset: '3', real: 12_401_000_000n })
    expect(nextToBond([poq, derby, row({ asset: '4', real: 4_969_000_000n })])?.t.asset).toBe('2')
    // a full curve waiting for its graduation, a graduated coin and an open Window are not on offer
    expect(nextToBond([poq, row({ asset: '5', status: 'completed', real: 40_000_000_000n }), row({ asset: '6', status: 'graduated', real: 40_000_000_000n }), row({ asset: '7', status: 'window', real: 30_000_000_000n })])?.t.asset).toBe('3')
  })

  it('never puts a coin that copies a well-known name in front', () => {
    const fake = row({ asset: '8', ticker: 'USDC', real: 30_000_000_000n })
    const real = row({ asset: '9', real: 5_000_000_000n })
    expect(nextToBond([fake, real])?.t.asset).toBe('9')
    expect(nextToBond([fake])).toBeNull()
  })

  it('says what is still missing, in whole ALGO rounded up', () => {
    expect(algoToBond(row({ asset: '1', real: 12_966_000_000n }))).toBe(27_034)
    expect(algoToBond(row({ asset: '1', real: 39_999_000_001n }))).toBe(1)
    expect(algoToBond(row({ asset: '1', real: 40_000_000_000n }))).toBe(0)
  })
})

describe('the quiet coins', () => {
  const row = (txns: number | null, status = 'curve') => ({ status, stats: txns === null ? null : Object.fromEntries(INTERVALS.map((i) => [i, { changePct: 0, volume: 0, traders: 0, txns }])) }) as unknown as CoinRow
  it('are the ones with no trade in the interval; an open Window or an unknown count is not quiet', () => {
    const rows = [row(3), row(0), row(0, 'window'), row(null), row(0)]
    const s = splitQuiet(rows, '24h')
    expect(s.active).toEqual([rows[0], rows[2], rows[3]])
    expect(s.quiet).toEqual([rows[1], rows[4]])
  })
})
