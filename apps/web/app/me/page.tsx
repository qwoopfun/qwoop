import type { Metadata } from 'next'
import { Suspense } from 'react'
import { DemoCashback } from '@/components/Cashback'
import { MeView } from '@/components/MeView'
import { PageHero } from '@/components/PageHero'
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
          <PageHero art="me" kicker="Your wallet" title="Your tokens" sub="Your Qwoop tokens, cashback, locks and orders, in one place." />
          <DemoCashback />
          <p className="empty">Connect a wallet once the app runs on chain to see your tokens here.</p>
        </>
      )}
    </main>
  )
}
