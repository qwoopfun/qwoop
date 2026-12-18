import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { OpsSign } from './OpsSign'

/**
 * A local-only signing desk for treasury operations that have no page of their own (the Valar
 * delegation of the factory, the treasury liquidity add and its LP lock): it loads an unsigned group
 * built by a CLI in contracts/deploy, shows every transaction, refuses anything that could move more
 * than it says, and asks the connected wallet to sign. It never exists in a production build: run it
 * with `next dev` on localhost.
 */
export const metadata: Metadata = { title: 'Ops: sign a group', robots: { index: false, follow: false } }

export default function OpsSignPage() {
  if (process.env.NODE_ENV === 'production') notFound()
  return (
    <main className="wrap narrow">
      <header className="page-head">
        <h1>Sign a treasury group</h1>
      </header>
      <OpsSign />
    </main>
  )
}
