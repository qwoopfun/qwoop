import type { Metadata } from 'next'
import { PageHero } from '@/components/PageHero'
import { VoteHome } from '@/components/VoteView'

export const metadata: Metadata = {
  title: 'Vote: Qwoop governance',
  description: 'Lock $QWOOP for vote power and vote on proposals with a free wallet signature. Every vote and the snapshot behind it are public.',
}

export default function VotePage() {
  return (
    <main className="wrap mp gov">
      <PageHero
        art="vote"
        kicker="Governance · $QWOOP"
        title="Holders decide what Qwoop does next"
        sub="Lock $QWOOP to get vote power, then vote with a free signature. Every vote is public. Locking gives a say, not rewards."
      />
      <VoteHome />
    </main>
  )
}
