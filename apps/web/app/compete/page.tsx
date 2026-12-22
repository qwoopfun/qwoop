import type { Metadata } from 'next'
import { CompeteBody } from '@/components/CompeteForm'
import { Icon } from '@/components/Icon'
import { PageHero } from '@/components/PageHero'
import Link from 'next/link'
import { AWARDS, payoutUrl } from '@/lib/awards'
import { PRIZES, ROUND, utc } from '@/lib/competition'

export const metadata: Metadata = {
  title: 'Competition: 1,000 ALGO for utility, 500 ALGO for memes',
  description: 'Launched a token on Qwoop? Enter it in the competition: 1,000 ALGO for the best utility, 500 ALGO for the best meme token, from the Qwoop treasury.',
}

export default function CompetePage() {
  const closed = Date.now() >= ROUND.closesAt
  // "paid" only once winners are published: a closed round with none yet still shows the prize pool
  const paidOut = closed && AWARDS.size > 0
  const paid = [...AWARDS.values()].reduce((sum, a) => sum + a.prizeAlgo, 0)
  return (
    <main className="wrap mp comp">
      <PageHero
        art="compete"
        kicker={paidOut ? `December 2026 round · ${AWARDS.size} prizes paid` : closed ? 'December 2026 round · closed' : 'December 2026 round · open'}
        title="The Qwoop competition"
        sub={paidOut ? 'Two prizes for tokens launched on Qwoop: one for the best thing built, one for the best meme. The team judged, the treasury paid, and both payments are on chain.' : 'Two prizes from the Qwoop treasury for tokens launched on qwoop.fun: one for the best thing built, one for the best meme. One winner each, judged by the team.'}
        figures={[
          paidOut ? { k: 'Paid to winners', v: `${paid.toLocaleString('en-US')} ALGO`, note: 'every payment public, linked below' } : { k: 'In prizes', v: '1,500 ALGO', note: 'from the Qwoop treasury' },
          { k: PRIZES.utility.title, v: PRIZES.utility.algo },
          { k: PRIZES.meme.title, v: PRIZES.meme.algo },
          paidOut ? { k: 'Entries closed', v: utc(ROUND.closesAt).split(',')[0]!, note: 'the next round has no date yet' } : { k: closed ? 'Entries closed' : 'Entries close', v: utc(ROUND.closesAt), note: `results ${utc(ROUND.resultsAt)}` },
        ]}
      />
      <div className="mp-grid">
        <div className="mp-main">
          <section id="winners" aria-labelledby="winners-title">
            <h2 id="winners-title" className="mp-h">
              Winners
            </h2>
            {AWARDS.size === 0 ? (
              <p className="empty none" data-glyph="trophy">No winners yet. The team posts them on {utc(ROUND.resultsAt)}.</p>
            ) : (
              <ul className="mh-cards comp-winners">
                {[...AWARDS].map(([asset, a]) => (
                  <li key={asset} id={`winner-${asset}`} className="mh-card comp-winner">
                    <p className="comp-cat">
                      <Icon name="trophy" size={14} /> {a.category}
                    </p>
                    <h3>
                      <Link href={`/t/${asset}`}>
                        ${a.ticker} <span className="mut">{a.name}</span>
                      </Link>
                    </h3>
                    <p className="mh-big">{a.prizeAlgo.toLocaleString('en-US')} ALGO</p>
                    <p className="fine">
                      Paid {new Date(a.paidOn).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}.{' '}
                      <a href={payoutUrl(a)} target="_blank" rel="noopener noreferrer">
                        See the payment<span className="sr-only"> (opens in a new tab)</span>
                      </a>
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <CompeteBody />
        </div>
        <aside className="mp-side">
          {closed && (
            <section className="panel" aria-labelledby="next-title">
              <h2 id="next-title">The next round</h2>
              <p className="fine">There is no date yet. When there is one, we will post it on Telegram and X first. Any token launched on Qwoop can enter, old or new.</p>
              <Link href="/launch" className="btn btn-brand wide">
                Launch a token
              </Link>
              <a href="https://t.me/qwoopfun" className="btn btn-soft wide" target="_blank" rel="noopener noreferrer">
                Follow on Telegram ↗
              </a>
            </section>
          )}
          <section className="panel" aria-labelledby="rules-title">
            <h2 id="rules-title">{closed ? 'How this round was judged' : 'The rules'}</h2>
            <ul className="mp-list">
              <li>
                <b>One entry per creator</b>, for a token launched on Qwoop, from the wallet that launched it.
              </li>
              <li>
                <b>No creator sells.</b> A creator who sells any of their own token is disqualified.
              </li>
              <li>
                <b>A 15-minute video call</b> with every finalist. Never recorded, no documents copied. No call, no prize.
              </li>
              <li>
                <b>Volume alone wins nothing.</b> We look at what was built, real holders and the community.
              </li>
              <li>
                <b>Paid within 48 hours</b> of announcing the winners, with the transaction posted in public.
              </li>
            </ul>
            <p className="fine">A prize is not an audit or an endorsement of a token, and it says nothing about its price or future. Not investment advice.</p>
          </section>
        </aside>
      </div>
    </main>
  )
}
