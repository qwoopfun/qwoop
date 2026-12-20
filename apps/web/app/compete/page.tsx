import type { Metadata } from 'next'
import { CompeteBody } from '@/components/CompeteForm'
import Link from 'next/link'
import { AWARDS, payoutUrl } from '@/lib/awards'
import { PRIZES, ROUND, utc } from '@/lib/competition'

export const metadata: Metadata = {
  title: 'Competition: 1,000 ALGO for utility, 500 ALGO for memes',
  description: 'Launched a token on Qwoop? Enter it in the competition: 1,000 ALGO for the best utility, 500 ALGO for the best meme token, from the Qwoop treasury.',
}

export default function CompetePage() {
  return (
    <main className="wrap narrow comp">
      <header className="pv-head">
        <h1>The Qwoop competition</h1>
        <p className="pv-sub">Two prizes from the Qwoop treasury, one winner each.</p>
      </header>
      <dl className="pv-tiles pv-2" aria-label="Prizes and dates">
        {(['utility', 'meme'] as const).map((c) => (
          <div key={c} className="pv-tile">
            <dt>{PRIZES[c].title}</dt>
            <dd>{PRIZES[c].algo}</dd>
            <dd className="pv-note">{PRIZES[c].what}</dd>
          </div>
        ))}
        <div className="pv-tile">
          <dt>Entries close</dt>
          <dd>{utc(ROUND.closesAt)}</dd>
        </div>
        <div className="pv-tile">
          <dt>The team posts the results</dt>
          <dd>{utc(ROUND.resultsAt)}</dd>
        </div>
      </dl>
      <p className="fine">Prizes are paid within 48 hours and the transaction is posted publicly. The top 3 in each category get a post on our X.</p>
      <section className="panel pv-foot" id="winners" aria-labelledby="winners-title">
        <div className="panel-head">
          <h2 id="winners-title">Winners</h2>
        </div>
        <ul className="comp-winners">
          {[...AWARDS].map(([asset, a]) => (
            <li key={asset} id={`winner-${asset}`} className="comp-winner">
              <div className="comp-row">
                <Link href={`/t/${asset}`}>
                  <b>${a.ticker}</b> {a.name}
                </Link>
                <span className="tag">{a.category}</span>
              </div>
              <p className="fine">
                {a.contest}: {a.prizeAlgo.toLocaleString('en-US')} ALGO paid by the Qwoop treasury on {a.paidOn}.{' '}
                <a href={payoutUrl(a)} target="_blank" rel="noopener noreferrer">
                  The payment<span className="sr-only"> (opens in a new tab)</span>
                </a>
              </p>
            </li>
          ))}
        </ul>
        <p className="fine">A prize goes to an entry, judged by the team. It is not an audit or an endorsement of the token, and it says nothing about its price or future. Not investment advice.</p>
      </section>
      <section className="panel pv-foot" aria-labelledby="rules-title">
        <div className="panel-head">
          <h2 id="rules-title">The rules</h2>
        </div>
        <dl className="pv-rules">
          <div>
            <dt>The token</dt>
            <dd>The token is launched on qwoop.fun, new or already live. One entry per creator wallet.</dd>
          </div>
          <div>
            <dt>Entering</dt>
            <dd>You enter with the wallet that launched the token: signing in proves it, no transaction needed.</dd>
          </div>
          <div>
            <dt>No creator sells</dt>
            <dd>The creator never sells their own token. A creator sell takes the entry out.</dd>
          </div>
          <div>
            <dt>The call</dt>
            <dd>Every finalist does a 15-minute video call with the team. Never recorded, no copy of any document. No call, no prize.</dd>
          </div>
          <div>
            <dt>Judging</dt>
            <dd>The team picks the winners. Volume alone wins nothing: we look at what you built, real holders and the community.</dd>
          </div>
        </dl>
        <p className="fine">The prizes reward building. They say nothing about the price or future of any token, and they aren&apos;t a reason to buy one. Not investment advice.</p>
      </section>
      <CompeteBody />
    </main>
  )
}
