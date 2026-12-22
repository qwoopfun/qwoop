import type { Metadata } from 'next'
import { BurnView } from '@/components/BurnView'
import { PageHero } from '@/components/PageHero'
import { LIVE } from '@/lib/api'
import './burn.css'

export const metadata: Metadata = {
  title: '$QWOOP burn',
  description: 'Every $QWOOP the buyback bought and sent to the BurnVault, read from the chain: how much, when, for how many ALGO, with each transaction.',
}

/** Like /stats: the numbers come from the API, read in the browser. */
export default function BurnPage() {
  if (!LIVE) {
    return (
      <main className="wrap mp bn">
        <PageHero art="burn" kicker="$QWOOP buyback and burn" title="$QWOOP burn" />
        <p className="empty none" data-glyph="flame">This copy of the site is not connected to the Qwoop indexer, so it has no burns to show.</p>
      </main>
    )
  }
  return <BurnView />
}
