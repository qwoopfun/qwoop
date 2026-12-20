import type { QwoopDb } from '@qwoop/db'
import { type RawBuilder, sql } from 'kysely'
import { type Run, atMost } from './stats.js'

/**
 * Who uses Qwoop, over time: the numbers a reviewer asks for first (active wallets per day, week and
 * month, new against returning, and whether the wallets of a week come back). A wallet is active when
 * it acts through Qwoop, as in the network section (src/stats.ts networkUse): a buy or sell on a bonding
 * curve, a Window deposit, or a swap built by the Qwoop Terminal. Pool swaps of graduated coins made
 * from other apps are left out (routers, not users), and so are the team's and the treasury's wallets.
 * Days and weeks are UTC; a week starts on Monday.
 */
export interface UserActivity {
  /** When these were counted (ISO). */
  asOf: string
  /** Distinct wallets active in the 24 hours, 7 days and 30 days before asOf. */
  dau: number
  wau: number
  mau: number
  /** Wallets that were ever active. */
  allTime: number
  /**
   * Over the last `stickinessDays` complete UTC days (30, or fewer while Qwoop is younger): the mean of
   * the daily active wallets over the wallets active in those days, in basis points (how many of the
   * period's users come on an ordinary day); null before the first complete day.
   */
  stickinessBps: number | null
  /** The complete UTC days the stickiness is over: 30, fewer while the first action is more recent, 0 with none. */
  stickinessDays: number
  /** The last `days` UTC days, today last (still filling): active wallets, those active for the first time ever, the rest. */
  days: DayActivity[]
  /**
   * The weekly cohorts of the last `cohortWeeks` weeks, oldest first: the wallets first active that week
   * (`size`), then `active[k]`, how many of them were active k weeks later (active[0] is the size). The
   * last slot of each row is the current week, still filling.
   */
  cohorts: Cohort[]
}

export interface DayActivity {
  day: string
  active: number
  new: number
  returning: number
}

export interface Cohort {
  week: string
  size: number
  active: number[]
}

export interface UserActivityOptions {
  days?: number
  cohortWeeks?: number
  run?: Run
}

const DAY_MS = 86_400_000
const isoDay = (t: Date) => t.toISOString().slice(0, 10)
/** The Monday that starts `t`'s UTC week. */
const weekStart = (t: Date) => {
  const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()))
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS)
}

/** The wallets' actions up to `now` as (who, block_time), the excluded wallets left out. */
function actions(exclude: readonly string[], now: Date): RawBuilder<unknown> {
  const ex = sql`cast(${[...exclude]} as text[])`
  return sql`select trader as who, block_time from qwoop.trades
        where phase = 'curve' and trader is not null and block_time <= ${now} and not (trader = any(${ex}))
      union all select depositor, block_time from qwoop.window_deposits
        where block_time <= ${now} and not (depositor = any(${ex}))
      union all select trader, block_time from qwoop.market_trades
        where via = 'qwoop' and block_time <= ${now} and not (trader = any(${ex}))`
}

const clampInt = (v: number | undefined, dflt: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v as number), lo), hi) : dflt

/**
 * The user activity as of `now`, in one query (one pass over the actions, one snapshot, so the numbers
 * agree with each other): the actions are first rolled up to one row per wallet and UTC day, and every
 * number is read from that.
 */
export async function userActivity(db: QwoopDb, exclude: readonly string[], now: Date, o: UserActivityOptions = {}): Promise<UserActivity> {
  const days = clampInt(o.days, 30, 1, 400)
  const cohortWeeks = clampInt(o.cohortWeeks, 8, 1, 104)
  const run = o.run ?? atMost(1)
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const firstDay = new Date(today.getTime() - (days - 1) * DAY_MS)
  // the 30 complete days before today, for the stickiness
  const monthFrom = new Date(today.getTime() - 30 * DAY_MS)
  const cohortFrom = new Date(weekStart(now).getTime() - (cohortWeeks - 1) * 7 * DAY_MS)
  const day = (t: Date) => sql`cast(${isoDay(t)} as date)`

  type Row = {
    w: { dau: number; wau: number; mau: number; all: number; first_day: string | null }
    days: { day: string; active: number; new: number }[]
    month: { wallet_days: number; wallets: number }
    cohorts: { week: string; k: number; n: number }[]
  }
  // every action is at or before now (actions()), so a wallet was active in (now - W, now] exactly
  // when its latest action is after now - W; d has one row per wallet and day, so count(*) over d
  // counts wallet-days
  const res = await run(() =>
    sql<Row>`with d as materialized (
        select who, (block_time at time zone 'UTC')::date as day, max(block_time) as last_at
        from (${actions(exclude, now)}) a group by 1, 2
      ), w as materialized (
        select who, min(day) as first_day, max(last_at) as last_at from d group by who
      )
      select
        (select json_build_object(
          'dau', count(*) filter (where last_at > ${new Date(now.getTime() - DAY_MS)}),
          'wau', count(*) filter (where last_at > ${new Date(now.getTime() - 7 * DAY_MS)}),
          'mau', count(*) filter (where last_at > ${new Date(now.getTime() - 30 * DAY_MS)}),
          'all', count(*),
          'first_day', to_char(min(first_day), 'YYYY-MM-DD')) from w) as w,
        (select coalesce(json_agg(x order by x.day), '[]'::json) from (
          select to_char(d.day, 'YYYY-MM-DD') as day, count(*)::int as active,
            (count(*) filter (where w.first_day = d.day))::int as new
          from d join w using (who) where d.day >= ${day(firstDay)} group by d.day) x) as days,
        (select json_build_object('wallet_days', count(*), 'wallets', count(distinct who))
          from d where d.day >= ${day(monthFrom)} and d.day < ${day(today)}) as month,
        (select coalesce(json_agg(x order by x.week, x.k), '[]'::json) from (
          select to_char(cw, 'YYYY-MM-DD') as week, k, count(distinct who)::int as n from (
            select d.who, cast(date_trunc('week', w.first_day::timestamp) as date) as cw,
              (cast(date_trunc('week', d.day::timestamp) as date) - cast(date_trunc('week', w.first_day::timestamp) as date)) / 7 as k
            from d join w using (who) where w.first_day >= ${day(cohortFrom)} and d.day >= ${day(cohortFrom)}) c
          group by cw, k) x) as cohorts`.execute(db),
  )
  const r = res.rows[0]

  const byDay = new Map((r?.days ?? []).map((d) => [d.day, d]))
  const dayList: DayActivity[] = []
  for (let t = firstDay.getTime(); t <= today.getTime(); t += DAY_MS) {
    const key = isoDay(new Date(t))
    const d = byDay.get(key)
    const active = d?.active ?? 0
    const fresh = d?.new ?? 0
    dayList.push({ day: key, active, new: fresh, returning: active - fresh })
  }

  const cohorts = new Map<string, number[]>()
  for (let w = 0; w < cohortWeeks; w++) {
    const start = new Date(cohortFrom.getTime() + w * 7 * DAY_MS)
    // a cohort has one slot per week from its own up to the current one
    cohorts.set(isoDay(start), new Array<number>(cohortWeeks - w).fill(0))
  }
  for (const row of r?.cohorts ?? []) {
    const slots = cohorts.get(row.week)
    if (slots !== undefined && row.k >= 0 && row.k < slots.length) slots[row.k] = row.n
  }

  // the stickiness is over the complete days since the first action, at most 30
  const firstAction = r?.w.first_day ? Date.parse(`${r.w.first_day}T00:00:00Z`) : null
  const stickinessDays = firstAction === null ? 0 : Math.max(0, Math.min(30, Math.round((today.getTime() - firstAction) / DAY_MS)))
  const dailySum = r?.month.wallet_days ?? 0
  const monthWallets = r?.month.wallets ?? 0
  return {
    asOf: now.toISOString(),
    dau: r?.w.dau ?? 0,
    wau: r?.w.wau ?? 0,
    mau: r?.w.mau ?? 0,
    allTime: r?.w.all ?? 0,
    stickinessBps: monthWallets === 0 || stickinessDays === 0 ? null : Math.round((dailySum / stickinessDays / monthWallets) * 10_000),
    stickinessDays,
    days: dayList,
    cohorts: [...cohorts].map(([week, active]) => ({ week, size: active[0] ?? 0, active })),
  }
}
