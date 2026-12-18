import type { Metadata } from 'next'
import Link from 'next/link'
import { FundFromChain } from '@/components/FundFromChain'

export const metadata: Metadata = {
  title: 'Fund from any chain',
  description: 'Send USDC, ETH, SOL or USDT from Base, Arbitrum, Ethereum, Polygon, Solana or Tron and receive ALGO or USDC in your own Algorand account, through SideShift.',
  alternates: { canonical: '/fund' },
}

const TRUST: [string, string, string][] = [
  ['M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6Z', 'Qwoop never holds your funds', 'SideShift holds the deposit only during the swap and pays your Algorand address directly.'],
  ['M4 12h16M12 4v16', '0% Qwoop commission', 'Qwoop charges nothing. The rate is SideShift’s and already includes its fees and the network fees.'],
  ['M3 12a9 9 0 1 0 3-6.7M3 4v5h5', 'A refund path from the start', 'Every order carries your refund address, so SideShift can send the funds back if a swap fails.'],
  ['M12 8v5M12 16h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z', 'Independent provider', 'SideShift runs the swap and can hold a deposit for review. Keep your SideShift order link.'],
]

const FAQ: [string, string][] = [
  ['How long does a swap take?', 'Usually minutes, depending on how fast the sending network confirms. SideShift can hold a deposit longer for a review.'],
  ['Are there any fees?', 'Qwoop adds none. SideShift’s rate already includes its fee and the network fees.'],
  ['Do I need to opt in to USDC on Algorand?', 'Yes, to receive USDC your Algorand account must be opted in to ASA 31566704. ALGO needs nothing.'],
  ['What if I send too little, too much, or on the wrong network?', 'Outside the limits, SideShift refunds to your refund address or asks you on its order page. Another coin or another network sent to the address can be lost.'],
  ['Why did SideShift pause my order?', 'SideShift reviews some deposits and handles them on its order page: open “Track on SideShift”.'],
]

/**
 * Funding from other chains through SideShift (apps/api/src/routes/fund.ts). Qwoop takes no commission
 * on it and never holds the funds: SideShift swaps and pays the user's Algorand address directly.
 */
export default function FundPage() {
  return (
    <main className="wrap doc fund">
      <Link href="/market" className="back">
        ‹ Market
      </Link>
      <header className="page-head vg-head">
        <div>
          <p className="vg-kicker">Cross-chain funding</p>
          <h1>
            Move crypto from other chains straight to <span className="vg-accent">Algorand.</span>
          </h1>
        </div>
      </header>
      <p className="lead">Send USDC, ETH, SOL or USDT from 6 networks. SideShift converts it and delivers ALGO or USDC to your own Algorand wallet. Qwoop adds 0% commission.</p>

      <ol className="fund-steps3">
        <li>
          <b>1. Pick your route</b>
          <span>The coin, its network, and what you get on Algorand.</span>
        </li>
        <li>
          <b>2. Send to the deposit address</b>
          <span>From your wallet or an exchange, within the limits shown.</span>
        </li>
        <li>
          <b>3. Receive on Algorand</b>
          <span>ALGO or USDC lands in your wallet, usually within minutes.</span>
        </li>
      </ol>

      <div className="fund-layout">
        <FundFromChain />
        <aside className="fund-trust" aria-label="Safeguards">
          <h2>Safeguards</h2>
          {TRUST.map(([d, t, p]) => (
            <div key={t}>
              <svg viewBox="0 0 24 24" aria-hidden>
                <path d={d} />
              </svg>
              <span>
                <b>{t}</b>
                <p>{p}</p>
              </span>
            </div>
          ))}
          <p className="fund-fine">
            No Algorand wallet yet? Install Pera, create an account and paste its address. Then trade on the <Link href="/market">Market</Link>.
          </p>
        </aside>
      </div>

      <section className="fund-faq">
        <h2>Questions</h2>
        {FAQ.map(([q, a]) => (
          <details key={q}>
            <summary>{q}</summary>
            <p>{a}</p>
          </details>
        ))}
      </section>
      <p className="vj-fine">
        Swaps are executed independently by SideShift (sideshift.ai). Qwoop provides this page, never holds your funds and is not affiliated with SideShift. Read the <Link href="/risks">risks</Link> before trading.
      </p>
    </main>
  )
}
