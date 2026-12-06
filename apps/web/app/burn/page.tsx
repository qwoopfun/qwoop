import type { Metadata } from 'next'
import { BurnView } from '@/components/BurnView'
import { LIVE } from '@/lib/api'
import './burn.css'

export const metadata: Metadata = {
  title: '$QWOOP burn',
  description: 'Every $QWOOP the buyback bought and sent to the BurnVault, read from the chain: how much, when, for how many ALGO, with each transaction.',
}

/** Static like /stats: the numbers come from the API, read in the browser. */
export default function BurnPage() {
  if (!LIVE) {
    return (
      <main className="wrap bn">
        <header className="page-head">
          <h1>$QWOOP burn</h1>
        </header>
        <p className="empty">This copy of the site is not connected to the Qwoop indexer, so it has no burns to show.</p>
      </main>
    )
  }
  return <BurnView />
}
