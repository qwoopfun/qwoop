import type { Metadata } from 'next'
import { CompeteBody } from '@/components/CompeteForm'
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
    <main className="wrap narrow comp">
      <PageHero
        art="compete"
        kicker={paidOut ? `December 2026 round · ${AWARDS.size} prizes paid` : closed ? 'December 2026 round · closed' : 'December 2026 round · open'}
        title="The Qwoop competition"
        sub="Two prizes from the Qwoop treasury for tokens launched on qwoop.fun: one for the best thing built, one for the best meme. One winner each, judged by the team."
        figures={[
          paidOut ? { k: 'Paid to winners', v: `${paid.toLocaleString('en-US')} ALGO`, note: 'every payment public, linked below' } : { k: 'In prizes', v: '1,500 ALGO', note: 'from the Qwoop treasury' },
          { k: PRIZES.utility.title, v: PRIZES.utility.algo },
          { k: PRIZES.meme.title, v: PRIZES.meme.algo },
          { k: closed ? 'Entries closed' : 'Entries close', v: utc(ROUND.closesAt), note: `results ${utc(ROUND.resultsAt)}` },
        ]}
      />
      <section className="pv-foot" id="winners" aria-labelledby="winners-title">
        <div className="pv-sec-head">
          <h2 id="winners-title">Winners</h2>
        </div>
        {AWARDS.size === 0 ? (
          <p className="empty none" data-glyph="trophy">No winners yet. The team posts them on {utc(ROUND.resultsAt)}.</p>
        ) : (
          <ul className="mh-cards comp-winners">
            {[...AWARDS].map(([asset, a]) => (
              <li key={asset} id={`winner-${asset}`} className="mh-card comp-winner">
                <div className="mh-card-top">
                  <span className="tag">{a.short}</span>
                </div>
                <h3>
                  <Link href={`/t/${asset}`}>
                    ${a.ticker} <span className="mut">{a.name}</span>
                  </Link>
                </h3>
                <p className="mh-big">{a.prizeAlgo.toLocaleString('en-US')} ALGO</p>
                <p className="fine">
                  {a.contest}, paid by the Qwoop treasury on {a.paidOn}.{' '}
                  <a href={payoutUrl(a)} target="_blank" rel="noopener noreferrer">
                    The payment<span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </p>
              </li>
            ))}
          </ul>
        )}
        <p className="fine">Prizes are paid within 48 hours and the transaction is posted publicly. The top 3 in each category get a post on our X. A prize goes to an entry, judged by the team. It is not an audit or an endorsement of the token, and it says nothing about its price or future. Not investment advice.</p>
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
