'use client'

import { useState } from 'react'
import { micro } from '@/lib/api'
import { fmtAlgo } from '@/lib/format'
import type { Period } from '@/lib/social'
import { LeaderboardBody, PERIODS, signedAlgo, useLeaders } from './LeaderboardPanel'
import { PageHero } from './PageHero'

/**
 * /leaderboard (21 Dec): the home page's leaderboard panel on a page of its own, with the period's numbers
 * in the head. The head always counts traders; the list under it switches to creators. Both read the same
 * shared request (LeaderboardPanel's fetchLeaders), so the head costs no extra call.
 */
export function LeaderboardPage() {
  const [period, setPeriod] = useState<Period>('1w')
  const rows = useLeaders('traders', period)
  const long = PERIODS.find((p) => p.id === period)!.long
  const list = Array.isArray(rows) ? rows : null
  const sum = (f: (r: NonNullable<typeof list>[number]) => number) => (list ?? []).reduce((a, r) => a + f(r), 0)
  const top = list?.[0]
  // a failed read shows a dash, not a loading mark that never ends
  const wait = rows === 'failed' ? '—' : '…'
  return (
    <main className="wrap narrow lb-page">
      <PageHero
        art="leaderboard"
        kicker={`Leaderboard · ${long}`}
        live={list !== null && list.length > 0}
        title="Who traded best on Qwoop"
        sub="Traders ranked by their estimated profit and creators by the fees their tokens earned, from every trade made through Qwoop. Read from the chain, refreshed every 30 seconds."
        figures={[
          { k: 'Top trader', v: top ? `${signedAlgo(top.profit)} ALGO` : list ? '—' : wait, note: 'estimated profit in the period' },
          { k: 'Traders ranked', v: list ? String(list.length) : wait, note: 'the top 50 at most' },
          { k: 'Their volume', v: list ? `${fmtAlgo(sum((r) => micro(r.volume)))} ALGO` : wait, note: 'bought and sold, added up' },
          { k: 'Their trades', v: list ? sum((r) => r.trades).toLocaleString('en-US') : wait, note: long },
        ]}
      >
        <p className="fine">A profit here is an estimate from trades through Qwoop only, not advice and not a promise of anything.</p>
      </PageHero>
      <LeaderboardBody period={period} onPeriod={setPeriod} />
    </main>
  )
}
