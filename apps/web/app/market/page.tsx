import type { Metadata } from 'next'
import Link from 'next/link'
import { Suspense } from 'react'
import { MarketView } from '@/components/MarketView'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = { title: 'Market', description: 'Algorand tokens with a funded ALGO pool on Tinyman v2 or Pact: trending, new pairs, gainers, liquidity. Live from the chain.' }

/** Rendered per request (the CSP nonce, app/layout.tsx); the list and its filters come from the API and the URL, in the browser. */
export default function MarketPage() {
  if (!LIVE) {
    return (
      <main className="wrap">
        <h1>Market</h1>
        <p className="lead">Algorand tokens with a funded ALGO pool on Tinyman v2 or Pact, read live from the chain. It opens when the app runs on chain.</p>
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
