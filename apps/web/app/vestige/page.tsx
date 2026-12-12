import type { Metadata } from 'next'
import Link from 'next/link'
import { VestigeJump } from '@/components/VestigeJump'

export const metadata: Metadata = {
  title: 'Coming from Vestige',
  description: 'Vestige closes on December 31, 2026. Charts, holders and swaps for Algorand tokens on the Qwoop Market: paste a Vestige link or an asset ID.',
}

/**
 * For Vestige's users before it closes (its site, API and swap aggregator, December 31, 2026, as Vestige announced in
 * November). Every claim about Qwoop here matches /risks and the Market. No Vestige logo or styling: we are not them.
 */
export default function VestigePage() {
  return (
    <main className="wrap narrow doc">
      <Link href="/market" className="back">
        ‹ Market
      </Link>
      <header className="page-head">
        <h1>Coming from Vestige?</h1>
      </header>
      <p className="lead">
        Vestige closes its site, its API and its swap aggregator on December 31, 2026. The Qwoop Market charts every Algorand token that has a Tinyman v2 pool, and you swap from your own wallet.
      </p>

      <VestigeJump />

      <p className="vj-tip">
        Saved Vestige links work too: change <code>vestige.fi</code> to <code>qwoop.fun</code>. For example, <code>vestige.fi/asset/31566704</code> becomes{' '}
        <Link href="/asset/31566704">qwoop.fun/asset/31566704</Link>.
      </p>

      <h2>What you get</h2>
      <ul>
        <li>
          <b>Live charts</b> in USD and ALGO for every token with a Tinyman v2 pool. A token with no Tinyman pool can trade on its Pact V2 pool.
        </li>
        <li>
          <b>Top holders</b>, with each wallet&apos;s share of the supply held outside the pool.
        </li>
        <li>
          <b>Flags</b> read from the token&apos;s settings (clawback, freeze), and a &quot;Verified&quot; mark for tokens in Tinyman&apos;s verified list.
        </li>
        <li>
          <b>Swaps you sign yourself.</b> The site checks every transaction before your wallet opens, and Qwoop never holds your funds.
        </li>
      </ul>

      <h2>What works differently</h2>
      <ul>
        <li>
          <b>One pool per swap.</b> A swap goes straight to the token&apos;s own pool, with no routing across several pools or exchanges. On a large trade, a router can sometimes find a better price.
        </li>
        <li>
          <b>Fees.</b> You pay the pool&apos;s fee (0.3% on Tinyman) and a 1% Qwoop fee, both shown before you sign. We pay the network fee on most trades.
        </li>
        <li>
          <b>No vaults.</b> Vestige says vault deposits stay reachable at legacy.vestige.fi. Take yours out there.
        </li>
      </ul>

      <p>
        Read <Link href="/risks">the risks</Link> before you trade. Questions, or an app that used the Vestige API? Tell us on <a href="https://t.me/qwoopfun">Telegram</a>.
      </p>
      <p className="vj-fine">Qwoop is not part of Vestige and has no ties to it.</p>
    </main>
  )
}
