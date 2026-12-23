import Link from 'next/link'
import { PaletteButton } from '@/components/CommandPalette'

export const metadata = { title: 'Not found', robots: { index: false } }

/**
 * Qwoop's own 404 (D8): without it Next shows its default page, whose inline style turns the body white under
 * the dark shell. A wrong token link is the usual way here, so it points at the places a token can be found.
 */
export default function NotFound() {
  return (
    <main className="wrap nf">
      <p className="nf-code tnum">404</p>
      <h1>This page is not on Qwoop.</h1>
      <p className="lead">The link may be old, or the token may not have launched here. Any Algorand token with a funded Tinyman v2 or Pact pool is on the Market.</p>
      <div className="nf-go">
        <Link href="/" className="btn btn-brand">
          Home
        </Link>
        <Link href="/market" className="btn nf-alt">
          Market
        </Link>
        <Link href="/coins" className="btn nf-alt">
          Coins
        </Link>
        <span className="nf-k fine">
          or press <PaletteButton /> to go anywhere
        </span>
      </div>
    </main>
  )
}
