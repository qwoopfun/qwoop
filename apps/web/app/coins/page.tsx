import type { Metadata } from 'next'
import { Suspense } from 'react'
import { DemoCoins } from '@/components/DemoCoins'
import { LiveCoins } from '@/components/LiveCoins'
import { LIVE } from '@/lib/api'
import { type CoinRow, INTERVALS, type Interval, demoCoinRow } from '@/lib/coins'
import { demoTokens } from '@/lib/demo'

export const metadata: Metadata = { title: 'Coins' }

/**
 * Rendered per request like every page (the CSP nonce, app/layout.tsx). The tab, interval and layout come
 * from the URL, read in the browser.
 */
export default function CoinsPage() {
  if (LIVE) {
    return (
      <Suspense fallback={<main className="wrap wide coins" />}>
        <LiveCoins />
      </Suspense>
    )
  }
  const byInterval = Object.fromEntries(INTERVALS.map((iv) => [iv, demoTokens().map((d) => demoCoinRow(d, iv))])) as Record<Interval, CoinRow[]>
  return (
    <Suspense fallback={<main className="wrap wide coins" />}>
      <DemoCoins byInterval={byInterval} />
    </Suspense>
  )
}
