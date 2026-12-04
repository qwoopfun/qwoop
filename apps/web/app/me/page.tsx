import type { Metadata } from 'next'
import { Cashback, DemoCashback } from '@/components/Cashback'
import { MyTokens } from '@/components/MyTokens'
import { LIVE } from '@/lib/api'

export const metadata: Metadata = { title: 'Your tokens', robots: { index: false } }

export default function MePage() {
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>Your tokens</h1>
      </header>
      {LIVE ? (
        <>
          <Cashback />
          <MyTokens />
        </>
      ) : (
        <>
          <DemoCashback />
          <p className="empty">Connect a wallet once the app runs on chain to see your tokens here.</p>
        </>
      )}
    </main>
  )
}
