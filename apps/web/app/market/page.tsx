import type { Metadata } from 'next'
import Link from 'next/link'
import { Suspense } from 'react'
import { MarketView } from '@/components/MarketView'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = { title: 'Market', description: 'Every token with a Tinyman v2 pool on Algorand: trending, new pairs, gainers, liquidity. Live from the chain.' }

/** Rendered per request (the CSP nonce, app/layout.tsx); the list and its filters come from the API and the URL, in the browser. */
export default function MarketPage() {
  if (!LIVE) {
    return (
      <main className="wrap">
        <h1>Market</h1>
        <p className="lead">Every token with a Tinyman v2 pool on Algorand, read live from the chain. It opens when the app runs on chain.</p>
        <Link className="btn btn-brand" href="/coins">
          See the demo coins
        </Link>
      </main>
    )
  }
  return (
    <Suspense fallback={<main className="wrap wide coins" />}>
      <MarketView />
    </Suspense>
  )
}
