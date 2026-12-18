import type { Metadata } from 'next'
import Link from 'next/link'
import { FundFromChain } from '@/components/FundFromChain'

export const metadata: Metadata = {
  title: 'Fund from any chain',
  description: 'Send USDC, ETH, SOL or USDT from Base, Arbitrum, Ethereum, Polygon, Solana or Tron and receive ALGO or USDC in your own Algorand account, through SideShift.',
  alternates: { canonical: '/fund' },
}

/**
 * Funding from other chains through SideShift (apps/api/src/routes/fund.ts). Qwoop takes no commission
 * on it and never holds the funds: SideShift swaps and pays the user's Algorand address directly.
 */
export default function FundPage() {
  return (
    <main className="wrap narrow doc fund">
      <Link href="/market" className="back">
        ‹ Market
      </Link>
      <header className="page-head vg-head">
        <div>
          <p className="vg-kicker">Fund from any chain</p>
          <h1>
            Coming from another chain? <span className="vg-accent">Send USDC, ETH or SOL, receive ALGO.</span>
          </h1>
        </div>
      </header>
      <p className="lead">
        Pick what you send and where you send it from. You get a deposit address, and the ALGO or USDC lands in your own Algorand account, usually within minutes. Then trade on the <Link href="/market">Market</Link>.
      </p>

      <FundFromChain />

      <h2>How it works</h2>
      <ul>
        <li>
          The swap is done by <b>SideShift</b> (sideshift.ai), not by Qwoop. For the few minutes of the swap your funds are with SideShift, then they are paid to the Algorand address you gave.
        </li>
        <li>
          <b>Qwoop takes no commission</b> on these swaps. The rate you see is SideShift&apos;s, including its fees and the network fees.
        </li>
        <li>
          SideShift does not serve some countries, and it can hold a deposit for review. If a swap fails, it sends the funds back to your refund address.
        </li>
        <li>
          Receiving USDC needs your Algorand account opted in to USDC (ASA 31566704). ALGO needs nothing.
        </li>
        <li>No Algorand wallet yet? Install Pera, create an account, and paste its address here.</li>
      </ul>
      <p className="vj-fine">
        Qwoop is not part of SideShift. Read the <Link href="/risks">risks</Link> before trading.
      </p>
    </main>
  )
}
