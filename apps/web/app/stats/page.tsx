import type { Metadata } from 'next'
import { Suspense } from 'react'
import { StatsView } from '@/components/StatsView'
import { LIVE } from '@/lib/api'
import './stats.css'

export const metadata: Metadata = {
  title: 'Stats',
  description: "Qwoop's numbers from the chain: launches, graduations, volume, fees, buyback and cashback, by week, month, quarter or year.",
}

/**
 * Rendered per request like every page (the CSP nonce, app/layout.tsx). The filters come from the URL and the
 * numbers from the API, both read in the browser.
 */
export default function StatsPage() {
  if (!LIVE) {
    return (
      <main className="wrap st">
        <header className="page-head st-head">
          <h1>Stats</h1>
        </header>
        <p className="empty">This copy of the site is not connected to the Qwoop indexer, so it has no numbers to show. Every number on this page comes from the chain; none are made up for a preview.</p>
      </main>
    )
  }
  return (
    <Suspense fallback={<main className="wrap st" />}>
      <StatsView />
    </Suspense>
  )
}
