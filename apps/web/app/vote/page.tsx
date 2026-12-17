import type { Metadata } from 'next'
import { VoteHome } from '@/components/VoteView'

export const metadata: Metadata = {
  title: 'Vote: Qwoop governance',
  description: 'Lock $QWOOP for vote power and vote on proposals with a free wallet signature. Every vote and the snapshot behind it are public.',
}

export default function VotePage() {
  return (
    <main className="wrap narrow gov">
      <header className="page-head">
        <h1>Qwoop governance</h1>
      </header>
      <p className="fine">
        Lock $QWOOP in QwoopLocker and you get vote power: the amount locked times the time the lock still runs, after a 14-day warm-up. The team posts proposals (a
        poll, a standard or a critical one, each with its own quorum and majority); a holder with 1% of the supply locked can submit one, and the team reviews it
        before the vote opens. Every wallet with power when a proposal opens can vote on it. A vote is a signature from your wallet: free, nothing is sent, standard
        and Falcon accounts alike. The snapshot and every signed vote are public, so anyone can recount a result from the chain. What wins gets done, and we post the
        proof.
      </p>
      <p className="fine">Locking gives vote power, not rewards. Nothing here says anything about the price of $QWOOP. Not investment advice.</p>
      <VoteHome />
    </main>
  )
}
