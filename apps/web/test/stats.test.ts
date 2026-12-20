import { describe, expect, it } from 'vitest'
import { type StatsResponse, type Totals, bucketLabel, changeWords, cohortShares, dayPeak, dayScale, daysSummary, changedCount, chartCsv, chartRows, chartTitle, drillRange, falconShare, microText, parseStatsQuery, statsHref, toCsv } from '../lib/stats'

const q = (s: string) => {
  const p = new URLSearchParams(s)
  return parseStatsQuery((k) => p.get(k))
}

const ZERO: Totals = {
  launches: 0, graduations: 0, graduatedOfLaunchedBps: null, trades: 0, traders: 0, volume: '0', volumeWindow: '0', volumeCurve: '0', volumePool: '0', feesToCreators: '0', feesToPlatform: '0',
  sweptToBuyback: '0', buybackPokes: 0, buybackSpent: '0', qwoopBurned: '0', cashbackPaid: '0', cashbackClaims: 0, cashbackPosted: '0', windowDeposits: '0', windowDepositors: 0,
}

/** December 2026 on the 3rd, compared with 1-3 November; three days of data, the rest to come. */
function stats(cur: Partial<Totals>, prev: Partial<Totals> | null): StatsResponse {
  const days = (m: number, n: number) => Array.from({ length: n }, (_, i) => ({ start: new Date(Date.UTC(2026, m, i + 1)).toISOString(), end: new Date(Date.UTC(2026, m, i + 2)).toISOString() }))
  const fill = <T,>(vals: T[], n: number) => [...vals, ...Array<null>(n - vals.length).fill(null)]
  return {
    period: { kind: 'month', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', until: '2026-12-03T12:00:00.000Z', label: 'December 2026', unit: 'day' },
    compare: prev ? { kind: 'previous', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', until: '2026-11-03T12:00:00.000Z', label: 'Nov 1 – Nov 3, 2026' } : null,
    totals: { current: { ...ZERO, ...cur }, compare: prev ? { ...ZERO, ...prev } : null },
    series: {
      buckets: days(11, 31),
      current: { volume: fill(['1000000', '0', '2500000'], 31), trades: fill([1, 0, 2], 31), launches: fill([1, 0, 0], 31), graduations: fill([0, 0, 0], 31) },
      compareBuckets: prev ? days(10, 30) : [],
      compare: prev ? { volume: Array(30).fill('500000'), trades: Array(30).fill(1), launches: Array(30).fill(0), graduations: Array(30).fill(0) } : null,
    },
    generatedAt: '2026-12-03T12:00:00.000Z',
    chain: null,
    apps: { factories: ['1'], buyback: '2', rewards: null, tinyman: '3' },
  }
}

describe('the filters in the URL', () => {
  it('reads the defaults, a period, a comparison and a custom range', () => {
    expect(q('')).toEqual({ period: 'month', compare: 'previous' })
    expect(q('period=quarter&compare=yoy')).toEqual({ period: 'quarter', compare: 'yoy' })
    expect(q('from=2026-11-02&to=2026-11-08')).toEqual({ period: 'custom', compare: 'previous', from: '2026-11-02', to: '2026-11-08' })
    // all time has nothing to compare with; nonsense falls back
    expect(q('period=all&compare=yoy')).toEqual({ period: 'all', compare: 'none' })
    expect(q('period=decade&compare=x')).toEqual({ period: 'month', compare: 'previous' })
    expect(q('from=2026-11-08&to=2026-11-02')).toEqual({ period: 'month', compare: 'previous' })
    expect(q('from=2025-12-01&to=2026-01-02').period).toBe('month')
  })

  it('writes only what differs from the default, and counts it', () => {
    expect(statsHref({ period: 'month', compare: 'previous' })).toBe('/stats')
    expect(statsHref({ period: 'year', compare: 'none' })).toBe('/stats?period=year&compare=none')
    expect(statsHref({ period: 'custom', compare: 'yoy', from: '2026-11-02', to: '2026-11-08' })).toBe('/stats?from=2026-11-02&to=2026-11-08&compare=yoy')
    expect(statsHref({ period: 'all', compare: 'none' })).toBe('/stats?period=all')
    expect([changedCount(q('')), changedCount(q('period=week')), changedCount(q('period=week&compare=none')), changedCount(q('period=all'))]).toEqual([0, 1, 2, 1])
  })
})

describe('the numbers in words', () => {
  it('says the change, or why there is none', () => {
    expect(changeWords(118, 100, 'November 2026')).toEqual({ text: '+18.0% vs November 2026', tone: 'up' })
    expect(changeWords(95, 100, 'November 2026')).toEqual({ text: '\u22125.0% vs November 2026', tone: 'dn' })
    expect(changeWords(3, 0, 'November 2026')).toEqual({ text: 'none in November 2026', tone: 'up' })
    expect(changeWords(0, 0, 'November 2026')?.text).toBe('none in November 2026 either')
    expect(changeWords(3, null, null)).toBeNull()
    expect(changeWords(1, 1_000, 'November 2026')).toEqual({ text: 'under 1% of November 2026', tone: 'dn' })
  })

  it('titles a chart with its conclusion', () => {
    expect(chartTitle(stats({ volume: '3500000' }, { volume: '2500000' }), 'volume')).toBe('Volume up 40.0% vs Nov 1 – Nov 3, 2026')
    expect(chartTitle(stats({ trades: 3 }, { trades: 4 }), 'trades')).toBe('Trades down 25.0% vs Nov 1 – Nov 3, 2026')
    expect(chartTitle(stats({ launches: 1 }, { launches: 0 }), 'launches')).toBe('Launches: 1, none in Nov 1 – Nov 3, 2026')
    expect(chartTitle(stats({}, {}), 'graduations')).toBe('No graduations yet in December 2026')
    expect(chartTitle(stats({ volume: '3500000' }, null), 'volume')).toBe('3.5 ALGO of volume, most on Dec 3, 2026')
  })

  it('lines the comparison up by bucket, days to come stay empty', () => {
    const rows = chartRows(stats({}, {}), 'volume')
    expect(rows).toHaveLength(31)
    expect(rows[2]).toMatchObject({ label: 'Dec 3, 2026', cur: 2.5, curRaw: '2.5', cmpLabel: 'Nov 3, 2026', cmp: 0.5 })
    expect(rows[3]!.cur).toBeNull()
    // November has no 31st
    expect(rows[30]).toMatchObject({ label: 'Dec 31, 2026', cmpBucket: null, cmp: null })
  })
})

describe('the files and labels', () => {
  it('writes exact ALGO and quotes CSV cells', () => {
    expect([microText('0'), microText('1500000'), microText('1'), microText('123456789012')]).toEqual(['0', '1.5', '0.000001', '123456.789012'])
    expect(toCsv([['a', 'b,c'], ['say "hi"', null]])).toBe('a,"b,c"\r\n"say ""hi""",\r\n')
    const csv = chartCsv(stats({}, {}), 'trades').split('\r\n')
    expect(csv[0]).toBe('bucket_start_utc,bucket_end_utc,trades_count,compare_bucket_start_utc,compare_bucket_end_utc,compare_trades_count')
    expect(csv[3]).toBe('2026-12-03T00:00:00.000Z,2026-12-04T00:00:00.000Z,2,2026-11-03T00:00:00.000Z,2026-11-04T00:00:00.000Z,1')
    expect(csv[4]).toBe('2026-12-04T00:00:00.000Z,2026-12-05T00:00:00.000Z,,2026-11-04T00:00:00.000Z,2026-11-05T00:00:00.000Z,1')
  })

  it('names buckets and keeps the drill-down within 400 days', () => {
    expect(bucketLabel({ start: '2026-11-30T00:00:00.000Z', end: '2026-12-07T00:00:00.000Z' }, 'week')).toBe('Nov 30 – Dec 6, 2026')
    expect(bucketLabel({ start: '2026-12-28T00:00:00.000Z', end: '2027-01-04T00:00:00.000Z' }, 'week')).toBe('Dec 28, 2026 – Jan 3, 2027')
    expect(bucketLabel({ start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' }, 'month')).toBe('December 2026')
    expect(bucketLabel({ start: '2026-11-15T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' }, 'month')).toBe('Nov 15 – Nov 30, 2026')
    expect(drillRange('2026-01-01T00:00:00.000Z', '2028-01-01T00:00:00.000Z')).toEqual({ from: '2026-11-27T00:00:00.000Z', to: '2028-01-01T00:00:00.000Z' })
  })
})

describe('falconShare', () => {
  const share = (actions: number, volume: string, wallets: number) => ({ actions, volume, wallets, terminalActions: 0, terminalVolume: '0' })
  it("gives Falcon-1024's share of the actions, the ALGO and the wallets, other signatures included in the whole", () => {
    const pq = { falcon: share(391, '288129714913', 29), ed25519: share(3_130, '2304152046140', 434), other: share(18, '208285009', 4), wallets: 467 }
    expect(falconShare(pq)).toEqual({ actionsBps: 1_105, volumeBps: 1_111, walletsBps: 621 })
  })
  it('has no share when nothing was signed', () => {
    const pq = { falcon: share(0, '0', 0), ed25519: share(0, '0', 0), other: share(0, '0', 0), wallets: 0 }
    expect(falconShare(pq)).toEqual({ actionsBps: null, volumeBps: null, walletsBps: null })
  })
})

describe('the users section helpers', () => {
  it('turns a cohort into the share of it that came back each later week', () => {
    expect(cohortShares({ size: 4, active: [4, 2, 1, 0] })).toEqual([5_000, 2_500, 0])
    expect(cohortShares({ size: 0, active: [0, 0] })).toEqual([null])
    expect(cohortShares({ size: 3, active: [3] })).toEqual([])
  })
  it('scales the daily bars to the busiest day, never to zero', () => {
    expect(dayScale([{ active: 2 }, { active: 7 }, { active: 0 }])).toBe(7)
    expect(dayScale([{ active: 0 }])).toBe(1)
    expect(dayScale([])).toBe(1)
    // the label says the real busiest day, 0 in an empty month
    expect(dayPeak([{ active: 0 }, { active: 0 }])).toBe(0)
    expect(dayPeak([{ active: 2 }, { active: 7 }])).toBe(7)
  })
  it('says the daily chart in words', () => {
    expect(daysSummary([{ day: '2026-12-01', active: 3, new: 1 }, { day: '2026-12-02', active: 9, new: 4 }, { day: '2026-12-03', active: 9, new: 0 }])).toBe(
      'Active wallets per day from 2026-12-01 to 2026-12-03: the busiest day was 2026-12-02 with 9; 5 wallets were new in these days. The last day is today, still filling.',
    )
    expect(daysSummary([])).toBe('No days to show.')
    expect(daysSummary([{ day: '2026-12-01', active: 1, new: 1 }])).toContain('1 wallet was new')
    expect(daysSummary([{ day: '2026-12-01', active: 0, new: 0 }, { day: '2026-12-02', active: 0, new: 0 }])).toBe('No active wallets from 2026-12-01 to 2026-12-02.')
  })
})
