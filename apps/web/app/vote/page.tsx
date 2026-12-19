import type { Metadata } from 'next'
import { VoteHome } from '@/components/VoteView'

export const metadata: Metadata = {
  title: 'Vote: Qwoop governance',
  description: 'Lock $QWOOP for vote power and vote on proposals with a free wallet signature. Every vote and the snapshot behind it are public.',
}

export default function VotePage() {
  return (
    <main className="wrap narrow gov">
      <header className="pv-head">
        <h1>Qwoop governance</h1>
        <p className="pv-sub">Lock $QWOOP for vote power, then vote with a free wallet signature.</p>
        <p className="fine">Locking gives vote power, not rewards. Nothing here says anything about the price of $QWOOP. Not investment advice.</p>
      </header>
      <VoteHome />
    </main>
  )
}
