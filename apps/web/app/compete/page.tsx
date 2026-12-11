import type { Metadata } from 'next'
import { CompeteBody } from '@/components/CompeteForm'
import { PRIZES, ROUND, utc } from '@/lib/competition'

export const metadata: Metadata = {
  title: 'Competition: 1,000 ALGO for utility, 500 ALGO for memes',
  description: 'Launched a token on Qwoop? Enter it in the competition: 1,000 ALGO for the best utility, 500 ALGO for the best meme token, from the Qwoop treasury.',
}

export default function CompetePage() {
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>The Qwoop competition</h1>
      </header>
      <p className="fine">
        Two prizes from the Qwoop treasury, one winner each. Entries close <b>{utc(ROUND.closesAt)}</b>, and the team posts the results on{' '}
        <b>{utc(ROUND.resultsAt)}</b>. Prizes are paid within 48 hours and the transaction is posted publicly. The top 3 in each category get a post on our X.
      </p>
      <div className="comp-prizes">
        {(['utility', 'meme'] as const).map((c) => (
          <section key={c} className={`panel comp-prize comp-${c}`} aria-label={PRIZES[c].title}>
            <p className="comp-kick">{PRIZES[c].title}</p>
            <p className="comp-algo">{PRIZES[c].algo}</p>
            <p className="fine">{PRIZES[c].what}</p>
          </section>
        ))}
      </div>
      <section className="panel" aria-labelledby="rules-title">
        <div className="panel-head">
          <h2 id="rules-title">The rules</h2>
        </div>
        <ul className="meme-rules">
          <li>The token is launched on qwoop.fun, new or already live. One entry per creator wallet.</li>
          <li>You enter with the wallet that launched the token: signing in proves it, no transaction needed.</li>
          <li>The creator never sells their own token. A creator sell takes the entry out.</li>
          <li>Every finalist does a 15-minute video call with the team. Never recorded, no copy of any document. No call, no prize.</li>
          <li>The team picks the winners. Volume alone wins nothing: we look at what you built, real holders and the community.</li>
        </ul>
        <p className="fine">The prizes reward building. They say nothing about the price or future of any token, and they aren&apos;t a reason to buy one. Not investment advice.</p>
      </section>
      <CompeteBody />
    </main>
  )
}
