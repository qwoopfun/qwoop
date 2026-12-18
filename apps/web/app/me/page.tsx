import type { Metadata } from 'next'
import { Suspense } from 'react'
import { DemoCashback } from '@/components/Cashback'
import { MeView } from '@/components/MeView'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = { title: 'Your tokens', robots: { index: false } }

export default function MePage() {
  return (
    <main className="wrap narrow">
      {LIVE ? (
        // ?watch= is read in the browser (useSearchParams): the page around it renders without it
        <Suspense fallback={<p className="empty">Loading…</p>}>
          <MeView />
        </Suspense>
      ) : (
        <>
          <header className="page-head">
            <h1>Your tokens</h1>
          </header>
          <DemoCashback />
          <p className="empty">Connect a wallet once the app runs on chain to see your tokens here.</p>
        </>
      )}
    </main>
  )
}
