'use client'

import Link from 'next/link'
import { useState } from 'react'
import { micro } from '@/lib/api'
import { fmtAlgo } from '@/lib/format'
import type { LeaderRow, Period } from '@/lib/social'
import { useWallet } from '@/lib/wallet'
import { LeaderboardBody, PERIODS, signedAlgo, useLeaders } from './LeaderboardPanel'
import { PageHero } from './PageHero'
import { openWallet } from './Wallet'

/** Where the connected wallet stands among the traders of the period, or how to get on the list. */
function YourPlace({ rows, long }: { rows: readonly LeaderRow[] | null; long: string }) {
  const me = useWallet().activeAddress
  const mine = me ? rows?.find((r) => r.address === me) : undefined
  return (
    <section className="panel" aria-labelledby="lb-you">
      <h2 id="lb-you">Your place</h2>
      {mine ? (
        <>
          <p className="mp-big tnum">#{mine.rank}</p>
          <p className="fine">
            {signedAlgo(mine.profit)} ALGO over {mine.trades} {mine.trades === 1 ? 'trade' : 'trades'}, {long}.
          </p>
          <Link href={`/u/${mine.address}`} className="btn btn-soft wide">
            Your public profile
          </Link>
        </>
      ) : (
        <>
          <p className="fine">{me ? `This wallet is not in the top 50 for ${long}.` : 'Connect a wallet to see where you stand.'}</p>
          {me ? (
            <Link href="/market" className="btn btn-soft wide">
              Open the Market
            </Link>
          ) : (
            <button type="button" className="btn btn-soft wide" onClick={openWallet}>
              Connect
            </button>
          )}
        </>
      )}
    </section>
  )
}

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
    <main className="wrap mp lb-page">
      <PageHero
        art="leaderboard"
        kicker={`Leaderboard · ${long}`}
        live={list !== null && list.length > 0}
        title="Who traded best on Qwoop"
        sub="Traders by estimated profit, creators by the fees their tokens generated. Every trade made through Qwoop counts, read from the chain every 30 seconds."
        figures={[
          { k: 'Top trader', v: top ? `${signedAlgo(top.profit)} ALGO` : list ? '—' : wait, note: 'estimated profit in the period' },
          { k: 'Traders ranked', v: list ? String(list.length) : wait, note: 'the top 50 at most' },
          { k: 'Their volume', v: list ? `${fmtAlgo(sum((r) => micro(r.volume)))} ALGO` : wait, note: 'bought and sold, added up' },
          { k: 'Their trades', v: list ? sum((r) => r.trades).toLocaleString('en-US') : wait, note: long },
        ]}
      />
      <div className="mp-grid">
        <div className="mp-main">
          <LeaderboardBody page period={period} onPeriod={setPeriod} />
        </div>
        <aside className="mp-side">
          <YourPlace rows={list} long={long} />
          <section className="panel" aria-labelledby="lb-how">
            <h2 id="lb-how">How this is counted</h2>
            <ul className="mp-list">
              <li>
                <b>Traders:</b> what they sold minus what they bought in the period, plus what they still hold at the last price.
              </li>
              <li>
                <b>Creators:</b> the fees their launches generated in the period.
              </li>
              <li>
                <b>Only trades through Qwoop.</b> The same wallet may have done better or worse elsewhere.
              </li>
            </ul>
            <p className="fine">These are estimates of the past. They say nothing about the future, and copying a wallet is not a plan.</p>
          </section>
        </aside>
      </div>
    </main>
  )
}
