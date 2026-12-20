'use client'

import { useEffect, useRef, useState } from 'react'
import { fmtBps } from '@/lib/format'
import { type UsersResponse, cohortShares, dayPeak, dayScale, daysSummary, fetchUsers, fmtInt } from '@/lib/stats'

/** "12 Dec" from "2026-12-12" (UTC). */
const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
/** "15:21 UTC" from an ISO time. */
const utcTime = (iso: string) => `${new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`

/**
 * Who uses Qwoop (20 Dec): active wallets over the last day, week and month, how many of the period's
 * wallets come on an ordinary day, the last 30 days split into new and returning wallets, and the
 * weekly cohorts with the share that came back each week after. Live and all time, whatever the
 * filters say; the team's and the treasury's wallets are left out (the API's src/kpi.ts). Today and
 * the current week are still filling and are drawn as such.
 */
export function StatsUsers() {
  const [data, setData] = useState<UsersResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const ac = new AbortController()
    setFailed(false)
    fetchUsers(ac.signal)
      .then((d) => setData(d))
      .catch(() => !ac.signal.aborted && setFailed(true))
    return () => ac.abort()
  }, [attempt])

  const head = (
    <div className="st-sec-head">
      <h2 id="st-users-t" ref={headingRef} tabIndex={-1}>
        Who uses Qwoop
      </h2>
      <span className="st-pq-tag">{data ? `Updated ${utcTime(data.asOf)}, not affected by filters` : 'Live, not affected by filters'}</span>
    </div>
  )
  if (data === null) {
    return (
      <section className="st-net st-users st-users-wait" id="users" aria-labelledby="st-users-t">
        {head}
        <div className="empty">
          <span role="status" aria-live="polite">
            {failed ? 'The counts did not answer.' : 'Loading the numbers…'}
          </span>
          {failed && (
            <button
              type="button"
              className="st-retry"
              onClick={() => {
                // the button goes away while loading: keep the focus in the section
                headingRef.current?.focus()
                setAttempt((a) => a + 1)
              }}
            >
              Try again
            </button>
          )}
        </div>
      </section>
    )
  }

  const scale = dayScale(data.days)
  const peak = dayPeak(data.days)
  const lastDay = data.days.length - 1
  const weeks = Math.max(0, ...data.cohorts.map((c) => c.active.length - 1))
  const lastCohort = data.cohorts.length - 1
  const young = data.stickinessDays > 0 && data.stickinessDays < 30
  return (
    <section className="st-net st-users" id="users" aria-labelledby="st-users-t">
      {head}
      <p className="fine st-net-lead">
        A wallet is active when it signs a curve trade, a Window deposit or a Terminal swap; the team&apos;s and the treasury&apos;s wallets are left out. These are wallets, not people: one person or bot can use several, and any
        trade size counts. Days and weeks in UTC.
      </p>

      <div className="st-facts st-net-grid st-users-grid">
        <article className="st-w">
          <div className="st-w-head">
            <h3>Active, last 24 hours</h3>
          </div>
          <p className="st-w-v tnum">{fmtInt(data.dau)}</p>
          <p className="fine">Wallets that acted in the last day</p>
        </article>
        <article className="st-w">
          <div className="st-w-head">
            <h3>Active, last 7 days</h3>
          </div>
          <p className="st-w-v tnum">{fmtInt(data.wau)}</p>
          <p className="fine">Wallets that acted in the last week</p>
        </article>
        <article className="st-w">
          <div className="st-w-head">
            <h3>Active, last 30 days</h3>
          </div>
          <p className="st-w-v tnum">{fmtInt(data.mau)}</p>
          <p className="fine">Of {fmtInt(data.allTime)} wallets ever</p>
        </article>
        <article className="st-w">
          <div className="st-w-head">
            <h3>{young ? `Daily share, last ${data.stickinessDays === 1 ? 'full day' : `${data.stickinessDays} full days`}` : 'Daily share of the month'}</h3>
          </div>
          {data.stickinessBps !== null ? <p className="st-w-v tnum">{fmtBps(data.stickinessBps)}</p> : <p className="st-w-none">{data.stickinessDays === 0 ? 'Shown after the first full UTC day' : 'No activity in these days'}</p>}
          <p className="fine">Average share of {young ? 'those' : 'the last 30 full'} days&apos; wallets active on a given day{young ? '; Qwoop is younger than 30 days' : ''}</p>
        </article>
      </div>

      <div className="st-users-cards">
        <article className="st-card">
          <div className="st-card-head">
            <h3>New and returning wallets, last 30 days</h3>
          </div>
          <div className="st-days" role="img" aria-label={daysSummary(data.days)}>
            {data.days.map((d, i) => (
              <div
                key={d.day}
                className={i === lastDay ? 'st-day st-day-today' : 'st-day'}
                title={`${shortDay(d.day)}${i === lastDay ? ' (today, so far)' : ''}: ${fmtInt(d.new)} new, ${fmtInt(d.returning)} returning`}
              >
                {d.new > 0 && <span className="st-day-new" style={{ height: `${(d.new / scale) * 100}%` }} />}
                {d.returning > 0 && <span className="st-day-ret" style={{ height: `${(d.returning / scale) * 100}%` }} />}
              </div>
            ))}
          </div>
          <div className="st-days-axis fine tnum" aria-hidden="true">
            <span>{data.days[0] ? shortDay(data.days[0].day) : ''}</span>
            <span>Busiest day: {fmtInt(peak)}</span>
            <span>Today, so far</span>
          </div>
          <p className="st-legend fine">
            <span className="st-key st-key-ret" aria-hidden="true" /> Returning <span className="st-key st-key-new" aria-hidden="true" /> New (first action ever)
          </p>
          <details className="st-days-table">
            <summary className="fine">The numbers by day</summary>
            <div className="st-cohort-wrap" tabIndex={0} role="region" aria-label="Active wallets by day">
              <table className="st-cohorts tnum" aria-label="Active, new and returning wallets by day, today first">
                <thead>
                  <tr>
                    <th scope="col">Day</th>
                    <th scope="col" className="st-col-k">Active</th>
                    <th scope="col" className="st-col-k">New</th>
                    <th scope="col" className="st-col-k">Returning</th>
                  </tr>
                </thead>
                <tbody>
                  {[...data.days].reverse().map((d, i) => (
                    <tr key={d.day}>
                      <th scope="row">
                        {shortDay(d.day)}
                        {i === 0 ? ' (today, so far)' : ''}
                      </th>
                      <td>{fmtInt(d.active)}</td>
                      <td>{fmtInt(d.new)}</td>
                      <td>{fmtInt(d.returning)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </article>

        <article className="st-card">
          <div className="st-card-head">
            <h3>Weekly cohorts: who came back</h3>
          </div>
          <div className="st-cohort-wrap" tabIndex={0} role="region" aria-label="Weekly cohorts">
            <table className="st-cohorts tnum" aria-label="Weekly cohorts" aria-describedby="st-cohorts-note">
              <thead>
                <tr>
                  <th scope="col">Week of</th>
                  <th scope="col" className="st-col-k">Wallets</th>
                  {Array.from({ length: weeks }, (_, k) => (
                    <th key={k} scope="col" className="st-col-k">
                      +{k + 1} wk
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.cohorts.map((c, row) => {
                  const shares = cohortShares(c)
                  const filling = row === lastCohort
                  return (
                    <tr key={c.week}>
                      <th scope="row">{shortDay(c.week)}</th>
                      <td className={filling ? 'st-cell-now' : undefined}>
                        {fmtInt(c.size)}
                        {filling && <span className="sr-only"> (this week, so far)</span>}
                      </td>
                      {Array.from({ length: weeks }, (_, k) => {
                        if (k >= shares.length) {
                          return (
                            <td key={k} className="st-cell-none">
                              <span className="sr-only">not yet</span>
                            </td>
                          )
                        }
                        const s = shares[k]
                        const now = k === shares.length - 1
                        const back = c.active[k + 1] ?? 0
                        const none = s === null || s === undefined
                        const words = none ? 'no wallets in this cohort' : `${fmtInt(back)} of ${fmtInt(c.size)} wallets${now ? ', this week so far' : ''}`
                        // --tx (#edf3fa) keeps at least 6.8:1 on --brand (#2d2df1), and more on any mix with --s2;
                        // the counts are read out from the hidden span only (no title, so not twice)
                        return (
                          <td key={k} className={now ? 'st-cell st-cell-now' : 'st-cell'} style={none ? undefined : { background: `color-mix(in srgb, var(--brand) ${Math.round(s / 100)}%, var(--s2))` }}>
                            {none ? <span aria-hidden="true">–</span> : fmtBps(s)}
                            <span className="sr-only"> ({words})</span>
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <p className="fine st-cohorts-note" id="st-cohorts-note">
            Wallets by the week of their first action, and the share of them active in each week after. Dashed cells are the current week, still filling.
          </p>
        </article>
      </div>
    </section>
  )
}
