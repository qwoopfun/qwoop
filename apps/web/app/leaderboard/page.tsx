import type { Metadata } from 'next'
import { LeaderboardPage } from '@/components/LeaderboardPage'
import { PageHero } from '@/components/PageHero'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = {
  title: 'Leaderboard',
  description: 'The Qwoop traders by estimated profit and the creators by fees earned, over 24 hours, 7 days, 30 days or all time, read from the chain.',
}

export default function Page() {
  if (!LIVE) {
    return (
      <main className="wrap narrow lb-page">
        <PageHero art="leaderboard" kicker="Leaderboard" title="Who traded best on Qwoop" />
        <p className="empty none" data-glyph="trophy">This copy of the site is not connected to the Qwoop indexer, so it has no leaderboard to show.</p>
      </main>
    )
  }
  return <LeaderboardPage />
}
