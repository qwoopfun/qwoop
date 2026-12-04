import { z } from 'zod'

/**
 * The calendar periods of the numbers page (/v1/stats). Everything is UTC; weeks run Monday to
 * Sunday. A period is a half-open range [from, to); `until` is where its data stops (now, for the
 * period that is still running). The comparison covers the same stretch of its own period: on
 * 4 December, "December" is compared with 1-4 November, not with the whole of November, so a month
 * that has just begun never reads as a collapse. Its series still spans the whole period, so the
 * chart shows where the last one ended up.
 */
export const PERIODS = ['week', 'month', 'quarter', 'year', 'ytd', 'all'] as const
export type PeriodKind = (typeof PERIODS)[number] | 'custom'
export const COMPARES = ['previous', 'yoy', 'none'] as const
export type CompareKind = (typeof COMPARES)[number]
export type BucketUnit = 'day' | 'week' | 'month'

export interface Bucket {
  start: Date
  end: Date
}

export interface Range {
  from: Date
  to: Date
  /** Where the data stops: min(to, now). */
  until: Date
  label: string
}

export interface Resolved {
  kind: PeriodKind
  current: Range
  compareKind: CompareKind
  compare: Range | null
  unit: BucketUnit
  /** The current period's buckets, old to new, covering [from, to). */
  buckets: Bucket[]
  /** The comparison's buckets, aligned with `buckets` by index (it may have one more or fewer). */
  compareBuckets: Bucket[]
}

const DAY = 86_400_000
/** The earliest custom date: nothing of Qwoop's exists before it. */
const EARLIEST = Date.UTC(2026, 0, 1)
/** A custom range is at most this many days. */
const MAX_CUSTOM_DAYS = 3_660

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const SHORT = MONTHS.map((m) => m.slice(0, 3))

const utc = (y: number, m: number, d = 1) => new Date(Date.UTC(y, m, d))
const addDays = (t: Date, n: number) => new Date(t.getTime() + n * DAY)
const addMonths = (t: Date, n: number) => utc(t.getUTCFullYear(), t.getUTCMonth() + n, t.getUTCDate())
const minDate = (a: Date, b: Date) => (a.getTime() <= b.getTime() ? a : b)
/** The same instant one year earlier (29 February becomes 1 March). */
const lastYear = (t: Date) => new Date(Date.UTC(t.getUTCFullYear() - 1, t.getUTCMonth(), t.getUTCDate(), t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds(), t.getUTCMilliseconds()))

export const dayStart = (t: Date) => utc(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())
/** Monday 00:00 UTC of the week holding t. */
export const weekStart = (t: Date) => addDays(dayStart(t), -((t.getUTCDay() + 6) % 7))
export const monthStart = (t: Date) => utc(t.getUTCFullYear(), t.getUTCMonth())
const quarterStart = (t: Date) => utc(t.getUTCFullYear(), t.getUTCMonth() - (t.getUTCMonth() % 3))

const fmtDay = (t: Date, year = true) => `${SHORT[t.getUTCMonth()]} ${t.getUTCDate()}${year ? `, ${t.getUTCFullYear()}` : ''}`
/** "Nov 3 – Nov 9, 2026" for [from, to): the last day shown is the day before `to`. */
function spanLabel(from: Date, to: Date): string {
  const last = addDays(to, -1)
  if (last.getTime() <= from.getTime()) return fmtDay(from)
  const sameYear = from.getUTCFullYear() === last.getUTCFullYear()
  return `${fmtDay(from, !sameYear)} – ${fmtDay(last)}`
}

function labelOf(kind: PeriodKind, from: Date, to: Date): string {
  switch (kind) {
    case 'week':
      return `Week of ${fmtDay(from)}`
    case 'month':
      return `${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`
    case 'quarter':
      return `Q${Math.floor(from.getUTCMonth() / 3) + 1} ${from.getUTCFullYear()}`
    case 'year':
      return `${from.getUTCFullYear()}`
    case 'ytd':
      return `${from.getUTCFullYear()} to date`
    case 'all':
      return 'All time'
    case 'custom':
      return spanLabel(from, to)
  }
}

/** The bucket unit: days up to a month, weeks up to about half a year, months beyond. */
export function unitFor(kind: PeriodKind, from: Date, to: Date): BucketUnit {
  if (kind === 'week' || kind === 'month') return 'day'
  if (kind === 'quarter' || kind === 'ytd') return 'week'
  if (kind === 'year' || kind === 'all') return 'month'
  const days = (to.getTime() - from.getTime()) / DAY
  return days <= 31 ? 'day' : days <= 190 ? 'week' : 'month'
}

/** [from, to) cut at day, Monday or first-of-month boundaries; the first and last may be partial. */
export function bucketsOf(from: Date, to: Date, unit: BucketUnit): Bucket[] {
  const out: Bucket[] = []
  let start = from
  while (start.getTime() < to.getTime()) {
    const next = unit === 'day' ? addDays(dayStart(start), 1) : unit === 'week' ? addDays(weekStart(start), 7) : addMonths(monthStart(start), 1)
    const end = minDate(next, to)
    out.push({ start, end })
    start = end
  }
  return out
}

/** The calendar period holding `now`. */
function periodAt(kind: Exclude<PeriodKind, 'custom' | 'all'>, now: Date): { from: Date; to: Date } {
  switch (kind) {
    case 'week': {
      const from = weekStart(now)
      return { from, to: addDays(from, 7) }
    }
    case 'month': {
      const from = monthStart(now)
      return { from, to: addMonths(from, 1) }
    }
    case 'quarter': {
      const from = quarterStart(now)
      return { from, to: addMonths(from, 3) }
    }
    case 'year':
      return { from: utc(now.getUTCFullYear(), 0), to: utc(now.getUTCFullYear() + 1, 0) }
    case 'ytd':
      // to the end of today: the year so far, whole days
      return { from: utc(now.getUTCFullYear(), 0), to: addDays(dayStart(now), 1) }
  }
}

/** The period just before [from, to) of the same kind. */
function previousOf(kind: PeriodKind, from: Date, to: Date): { from: Date; to: Date } {
  switch (kind) {
    case 'week':
      return { from: addDays(from, -7), to: from }
    case 'month':
      return { from: addMonths(from, -1), to: from }
    case 'quarter':
      return { from: addMonths(from, -3), to: from }
    case 'year':
      return { from: utc(from.getUTCFullYear() - 1, 0), to: from }
    // the year before, to the same day: the only "previous" a year-to-date has
    case 'ytd':
      return { from: lastYear(from), to: lastYear(to) }
    case 'custom':
    case 'all': {
      const len = to.getTime() - from.getTime()
      return { from: new Date(from.getTime() - len), to: from }
    }
  }
}

/** The comparison's name; cut to the same stretch as a running period, it names the days it covers. */
function compareLabel(kind: PeriodKind, from: Date, to: Date, until: Date, partial: boolean): string {
  return partial ? spanLabel(from, addDays(dayStart(new Date(until.getTime() - 1)), 1)) : labelOf(kind, from, to)
}

/**
 * Resolves a request to its ranges and buckets. `firstAt` is the earliest indexed activity (the
 * start of "all"); `now` is passed in so the tests can pin it.
 */
export function resolvePeriod(q: { period: PeriodKind; compare: CompareKind; from?: Date; to?: Date }, now: Date, firstAt: Date | null): Resolved {
  let from: Date
  let to: Date
  if (q.period === 'custom') {
    from = q.from!
    to = q.to!
  } else if (q.period === 'all') {
    from = monthStart(firstAt !== null && firstAt.getTime() < now.getTime() ? firstAt : now)
    to = addMonths(monthStart(now), 1)
  } else {
    ;({ from, to } = periodAt(q.period, now))
  }
  const until = minDate(to, now)
  const unit = unitFor(q.period, from, to)
  const current: Range = { from, to, until, label: labelOf(q.period, from, to) }
  // "all" has nothing before it
  const compareKind: CompareKind = q.period === 'all' ? 'none' : q.compare
  let compare: Range | null = null
  if (compareKind !== 'none') {
    const c = compareKind === 'yoy' ? { from: lastYear(from), to: lastYear(to) } : previousOf(q.period, from, to)
    const partial = until.getTime() < to.getTime()
    const cUntil = minDate(c.to, new Date(c.from.getTime() + (until.getTime() - from.getTime())))
    compare = { from: c.from, to: c.to, until: minDate(cUntil, now), label: compareLabel(q.period, c.from, c.to, cUntil, partial) }
  }
  return {
    kind: q.period,
    current,
    compareKind,
    compare,
    unit,
    buckets: bucketsOf(from, to, unit),
    compareBuckets: compare ? bucketsOf(compare.from, compare.to, unit) : [],
  }
}

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD')
  .transform((s, ctx) => {
    const d = new Date(`${s}T00:00:00Z`)
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      ctx.addIssue({ code: 'custom', message: 'not a calendar date' })
      return z.NEVER
    }
    return d
  })

/**
 * The query of /v1/stats: `period` (default month), `compare` (default previous), or a custom
 * `from`/`to` (both, as YYYY-MM-DD, `to` inclusive; `period` then is absent or "custom").
 */
export const statsQuery = z
  .object({
    period: z.enum([...PERIODS, 'custom']).optional(),
    compare: z.enum(COMPARES).default('previous'),
    from: isoDay.optional(),
    to: isoDay.optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    const custom = q.from !== undefined || q.to !== undefined || q.period === 'custom'
    if (!custom) return
    if (q.period !== undefined && q.period !== 'custom') ctx.addIssue({ code: 'custom', path: ['period'], message: 'from/to make a custom period: leave period out or set it to "custom"' })
    if (q.from === undefined || q.to === undefined) return ctx.addIssue({ code: 'custom', path: [q.from === undefined ? 'from' : 'to'], message: 'a custom period needs both from and to' })
    // zod runs refinements even when a field failed: compare only two real dates
    if (!(q.from instanceof Date) || !(q.to instanceof Date)) return
    if (q.to.getTime() < q.from.getTime()) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to is before from' })
    if (q.from.getTime() < EARLIEST) ctx.addIssue({ code: 'custom', path: ['from'], message: 'from is before 2026' })
    if ((q.to.getTime() - q.from.getTime()) / DAY + 1 > MAX_CUSTOM_DAYS) ctx.addIssue({ code: 'custom', path: ['to'], message: `at most ${MAX_CUSTOM_DAYS} days` })
  })
  .transform((q) =>
    q.from !== undefined && q.to !== undefined
      ? { period: 'custom' as const, compare: q.compare, from: q.from, to: addDays(q.to, 1) }
      : { period: (q.period ?? 'month') as Exclude<PeriodKind, 'custom'>, compare: q.compare },
  )

/** The drill-down's range: two instants (ISO), at most 400 days apart. */
export const bucketQuery = z
  .object({
    from: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
    to: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
    list: z.enum(['launches', 'graduations', 'trades']).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
    offset: z.coerce.number().int().min(0).max(5_000).default(0),
  })
  .strict()
  // zod runs refinements even when a field failed: check only two real dates
  .superRefine((q, ctx) => {
    if (!(q.from instanceof Date) || !(q.to instanceof Date)) return
    if (q.to.getTime() <= q.from.getTime()) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be after from' })
    else if (q.to.getTime() - q.from.getTime() > 400 * DAY) ctx.addIssue({ code: 'custom', path: ['to'], message: 'at most 400 days' })
  })
