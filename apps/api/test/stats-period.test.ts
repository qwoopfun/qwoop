import { describe, expect, it } from 'vitest'
import { bucketIndex } from '../src/stats.js'
import { bucketsOf, resolvePeriod, statsQuery, weekStart } from '../src/stats-period.js'

/** The calendar math of /v1/stats, offline: UTC, weeks Monday to Sunday, comparisons over the same stretch. */
const NOW = new Date('2026-12-04T15:00:00Z') // a Friday
const iso = (d: Date) => d.toISOString()
const day = (s: string) => new Date(`${s}T00:00:00Z`)

describe('the periods', () => {
  it('a month: December by day, compared with the same four days of November', () => {
    const p = resolvePeriod(statsQuery.parse({}), NOW, null)
    expect([iso(p.current.from), iso(p.current.to), iso(p.current.until)]).toEqual(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', iso(NOW)])
    expect(p.current.label).toBe('December 2026')
    expect(p.unit).toBe('day')
    expect(p.buckets).toHaveLength(31)
    expect(p.compare!.label).toBe('Nov 1 – Nov 4, 2026')
    expect([iso(p.compare!.from), iso(p.compare!.until), iso(p.compare!.to)]).toEqual(['2026-11-01T00:00:00.000Z', '2026-11-04T15:00:00.000Z', '2026-12-01T00:00:00.000Z'])
    // the comparison's series spans the whole of November
    expect(p.compareBuckets).toHaveLength(30)
  })

  it('a week runs Monday to Sunday', () => {
    const p = resolvePeriod(statsQuery.parse({ period: 'week' }), NOW, null)
    expect(iso(p.current.from)).toBe('2026-11-30T00:00:00.000Z')
    expect(p.current.label).toBe('Week of Nov 30, 2026')
    expect(p.buckets).toHaveLength(7)
    expect(iso(p.compare!.from)).toBe('2026-11-23T00:00:00.000Z')
    expect(iso(weekStart(day('2026-11-29')))).toBe('2026-11-23T00:00:00.000Z') // a Sunday belongs to the week before
  })

  it('a quarter and the year so far go by week; the first week may be cut', () => {
    const q = resolvePeriod(statsQuery.parse({ period: 'quarter' }), NOW, null)
    expect([q.current.label, iso(q.current.from), q.unit]).toEqual(['Q4 2026', '2026-10-01T00:00:00.000Z', 'week'])
    // 1 October 2026 is a Thursday: the first bucket is Thursday to Sunday
    expect([iso(q.buckets[0]!.start), iso(q.buckets[0]!.end)]).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-05T00:00:00.000Z'])
    expect(iso(q.compare!.from)).toBe('2026-07-01T00:00:00.000Z')
    const ytd = resolvePeriod(statsQuery.parse({ period: 'ytd' }), NOW, null)
    expect([ytd.current.label, iso(ytd.current.to), ytd.compare!.label]).toEqual(['2026 to date', '2026-12-05T00:00:00.000Z', 'Jan 1 – Dec 4, 2025'])
  })

  it('a year goes by month; year over year is the same months a year back', () => {
    const p = resolvePeriod(statsQuery.parse({ period: 'year', compare: 'yoy' }), NOW, null)
    expect([p.current.label, p.unit, p.buckets.length]).toEqual(['2026', 'month', 12])
    expect([iso(p.compare!.from), iso(p.compare!.to)]).toEqual(['2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'])
    const m = resolvePeriod(statsQuery.parse({ period: 'month', compare: 'yoy' }), NOW, null)
    expect(m.compare!.label).toBe('Dec 1 – Dec 4, 2025')
  })

  it('all time starts at the first month with activity and has nothing to compare with', () => {
    const p = resolvePeriod(statsQuery.parse({ period: 'all', compare: 'previous' }), NOW, new Date('2026-11-17T10:00:00Z'))
    expect([iso(p.current.from), p.unit, p.buckets.length, p.compare, p.compareKind]).toEqual(['2026-11-01T00:00:00.000Z', 'month', 2, null, 'none'])
    // nothing indexed yet: the current month
    expect(resolvePeriod(statsQuery.parse({ period: 'all' }), NOW, null).buckets).toHaveLength(1)
  })

  it('a custom range: `to` is inclusive, the previous range has the same length, the bucket follows the length', () => {
    const p = resolvePeriod(statsQuery.parse({ from: '2026-11-10', to: '2026-11-16' }), NOW, null)
    expect([p.kind, p.current.label, iso(p.current.to), p.unit, p.buckets.length]).toEqual(['custom', 'Nov 10 – Nov 16, 2026', '2026-11-17T00:00:00.000Z', 'day', 7])
    expect([iso(p.compare!.from), iso(p.compare!.to), p.compare!.label]).toEqual(['2026-11-03T00:00:00.000Z', '2026-11-10T00:00:00.000Z', 'Nov 3 – Nov 9, 2026'])
    expect(resolvePeriod(statsQuery.parse({ from: '2026-01-01', to: '2026-04-30' }), NOW, null).unit).toBe('week')
    expect(resolvePeriod(statsQuery.parse({ period: 'custom', from: '2026-01-01', to: '2026-11-30' }), NOW, null).unit).toBe('month')
  })

  it('refuses what it does not understand', () => {
    const bad = (q: Record<string, string>) => expect(() => statsQuery.parse(q)).toThrow()
    bad({ period: 'decade' })
    bad({ compare: 'last' })
    bad({ from: '2026-11-01' })
    bad({ from: '2026-11-10', to: '2026-11-01' })
    bad({ from: '2026-02-30', to: '2026-03-01' })
    bad({ from: '2025-12-31', to: '2026-01-02' })
    bad({ period: 'month', from: '2026-11-01', to: '2026-11-02' })
    bad({ period: 'month', junk: '1' })
  })
})

describe('the buckets', () => {
  it('are contiguous, cut at the range, and a time finds its own', () => {
    const b = bucketsOf(day('2026-11-04'), day('2026-12-02'), 'week')
    expect(b.map((x) => x.start.toISOString().slice(0, 10))).toEqual(['2026-11-04', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'])
    expect(iso(b.at(-1)!.end)).toBe('2026-12-02T00:00:00.000Z')
    expect(bucketIndex(b, day('2026-11-09').getTime())).toBe(1)
    expect(bucketIndex(b, day('2026-11-08').getTime() + 1)).toBe(0)
    expect(bucketIndex(b, day('2026-12-02').getTime())).toBe(-1)
    expect(bucketsOf(day('2026-11-15'), day('2027-02-01'), 'month').map((x) => x.start.toISOString().slice(0, 10))).toEqual(['2026-11-15', '2026-12-01', '2027-01-01'])
  })
})
