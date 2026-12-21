import type { Metadata } from 'next'
import Link from 'next/link'
import { LaunchForm } from '@/components/LaunchForm'
import { LIVE } from '@/lib/api'
import './launch.css'

export const metadata: Metadata = { title: 'Launch a token' }

export default function LaunchPage() {
  return (
    <main className="wrap launch-wrap">
      <Link href="/" className="back">
        ‹ Launches
      </Link>
      <header className="page-head">
        <h1>Launch a token</h1>
      </header>
      {LIVE ? (
        <LaunchForm />
      ) : (
        <p className="empty">Launching opens when the app runs on chain. Until then, the launches page shows demo tokens on the real curve.</p>
      )}
      <p className="fine">
        Before you launch, read the <Link href="/risks">risks</Link> and the <Link href="/terms">terms</Link>.
      </p>
    </main>
  )
}
