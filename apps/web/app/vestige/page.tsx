import type { Metadata } from 'next'
import Link from 'next/link'
import { VestigeImport } from '@/components/VestigeImport'
import { VestigeJump } from '@/components/VestigeJump'

export const metadata: Metadata = {
  title: 'Coming from Vestige',
  description: 'Vestige closes on 31 December 2026. Open your charts on the Qwoop Market, bring your watchlist in one paste, and point your bots at a Vestige-compatible API.',
  alternates: { canonical: '/vestige' },
}

const COMPAT = 'https://api.qwoop.fun/vestige/v4'
const SUPPLY = 'https://api.qwoop.fun/v1/supply'

// every route and parameter below is read from apps/api/src/routes/vestige.ts and supply.ts
const ROUTES: { path: string; what: string }[] = [
  { path: '/assets?asset_ids=', what: 'Name, ticker, decimals, total supply, creator, roles and creation time, for up to 100 assets.' },
  { path: '/assets/price?asset_ids=&denominating_asset_id=', what: 'Price per whole token, in ALGO (0) or USDC (31566704).' },
  { path: '/assets/list', what: 'Price, price 1 h / 1 d / 7 d ago, volume, swaps, TVL, supply and market cap. order_by, order_dir, limit (up to 250), offset, asset_ids, protocol_id, labels, range filters.' },
  { path: '/assets/search?query=', what: 'The same rows, by name, ticker or asset ID.' },
  { path: '/assets/{asset_id}/candles', what: 'interval in seconds (60, 300, 900, 3600, 14400, 86400, or a multiple of one), start, end; up to 1,500 candles.' },
  { path: '/protocols', what: 'Tinyman v2 (2), Pact weighted (100) and Qwoop curves (200), with TVL in ALGO.' },
  { path: '/networks', what: 'Algorand mainnet (network_id 0), with the last round read.' },
  { path: '/ping', what: 'An empty answer, for health checks.' },
]

const CURL = `# before
curl "https://api.vestigelabs.org/assets/price?asset_ids=31566704&network_id=0"
# after
curl "${COMPAT}/assets/price?asset_ids=31566704&network_id=0"`

/**
 * For Vestige's users before it closes (its site, API and swap aggregator, 31 December 2026, as
 * Vestige announced in November). Every claim about Qwoop here matches what is live on mainnet, /risks
 * and the Market; features still in the works are named as coming, nothing more. No Vestige logo or
 * styling: we are not them.
 */
export default function VestigePage() {
  return (
    <main className="wrap narrow doc vestige">
      <Link href="/market" className="back">
        ‹ Market
      </Link>
      <header className="page-head vg-head">
        <div>
          <p className="vg-kicker">Coming from Vestige?</p>
          <h1>
            Vestige closes on 31 Dec. <span className="vg-accent">Your charts and watchlist can move to Qwoop.</span>
          </h1>
        </div>
      </header>
      <p className="lead">
        Vestige closes its site, its API and its swap aggregator on 31 December 2026. Thank you to its team for the charts Algorand used every day. The Qwoop Market charts every Algorand token with a Tinyman v2 or Pact pool, and you swap from your own
        wallet.
      </p>

      <VestigeJump />

      <p className="vj-tip">
        Saved Vestige links work too: change <code>vestige.fi</code> to <code>qwoop.fun</code>. For example, <code>vestige.fi/asset/31566704</code> becomes <Link href="/asset/31566704">qwoop.fun/asset/31566704</Link>.
      </p>

      <p className="vj-tip">
        Have tokens in a Vestige vault? The vaults are applications on Algorand and stay after Vestige closes: <Link href="/vestige/vaults">see every vault, what is left in it and when it releases</Link>.
      </p>

      <div id="import" className="vg-anchor">
        <VestigeImport />
      </div>

      <h2>What the Terminal gives you today</h2>
      <ul className="vg-list">
        <li>
          <b>Live charts</b> in USD and ALGO, from 1 minute to 1 day candles, for every token with a funded Tinyman v2 or Pact pool, from the day it trades (we read trades since 5 December 2026).
        </li>
        <li>
          <b>Top holders</b>, read from the chain, with each wallet&apos;s share of the supply held outside the pool.
        </li>
        <li>
          <b>Flags</b> read from the token&apos;s settings (clawback, freeze, manager), and a &quot;Verified&quot; mark for tokens in Tinyman&apos;s verified list.
        </li>
        <li>
          <b>A reserve watch</b> on every pool: when the value behind a pool share drops without a matching withdrawal, the pool gets an alert and Qwoop stops building buys into it.
        </li>
        <li>
          <b>Creator trades</b> in the <Link href="/docs/api#terminal">public API</Link>: a feed of the trades made by the wallet that created each token.
        </li>
        <li>
          <b>Swaps you sign yourself.</b> The site checks every transaction before your wallet opens, and Qwoop never holds your funds.
        </li>
        <li>
          <b>A watchlist</b> on the Market, saved to your wallet&apos;s sign-in, for up to 200 tokens.
        </li>
        <li>
          <b>Limit orders</b> on the Terminal: set a price, or drag the line on the chart, and the order waits in an immutable contract until the pool pays it. 1% only on the fill; cancel any time.
        </li>
        <li>
          <b>Token locks</b> in the <Link href="/vote">Qwoop Locker</Link>: lock tokens for a set time and they come back when the lock ends.
        </li>
      </ul>

      <h2>What works differently</h2>
      <ul>
        <li>
          <b>Two exchanges, no aggregator.</b> When a token has an ALGO pool on both Tinyman and Pact, a large swap can be split between them. Qwoop does not route through other exchanges or aggregators.
        </li>
        <li>
          <b>Fees.</b> You pay the pool&apos;s fee (0.3% on Tinyman) and a 1% Qwoop fee, both shown before you sign. We pay the network fee on most trades.
        </li>
        <li>
          <b>No vaults.</b> Vestige says vault deposits stay reachable at legacy.vestige.fi. Take yours out there.
        </li>
      </ul>

      <section id="developers" className="vg-dev">
        <h2>For developers: a Vestige-compatible API</h2>
        <p>
          If a bot, a dashboard or a wallet reads the Vestige API, change the base URL and keep your code. The routes below answer with the field names and shapes of Vestige&apos;s v4 schemas, from the Qwoop database only.
        </p>
        <pre className="vg-code">{CURL}</pre>
        <div className="vg-table-wrap" tabIndex={0} role="region" aria-label="Vestige-compatible routes">
          <table className="vg-table">
            <caption className="sr-only">Routes under {COMPAT}</caption>
            <thead>
              <tr>
                <th scope="col">GET {COMPAT}</th>
                <th scope="col">What it answers</th>
              </tr>
            </thead>
            <tbody>
              {ROUTES.map((r) => (
                <tr key={r.path}>
                  <th scope="row">
                    <code>{r.path}</code>
                  </th>
                  <td>{r.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="vg-list">
          <li>
            <b>Algorand mainnet only.</b> network_id must be 0. Prices come in ALGO (denominating_asset_id 0) or USDC (31566704); other denominations answer 422.
          </li>
          <li>
            <b>Tokens on the Terminal and Qwoop launches.</b> Every token with at least 1 ALGO in a Tinyman v2 or Pact pool, traded lately or not, and Qwoop launches still on their curve (protocol 200). An asset we do not index prices as 0 with confidence 0.
          </li>
          <li>
            <b>Fields we do not have come as null</b>: views, Vestige&apos;s lockup and vault figures, descriptions and replies, and the token volume of a candle (ask for volume_in_denominating_asset=true to get it in ALGO or USDC). The full list is at{' '}
            <code>GET {COMPAT}/</code>.
          </li>
          <li>
            <b>Not supported:</b> the swap aggregator, pools, swaps, wallets, vaults, notes, history and composition. An unknown route answers 404 with the list of supported ones; a filter we cannot honour answers 422 instead of an unfiltered list.
          </li>
          <li>
            <b>120 requests a minute</b> per client across these routes, of which 60 to candles and search; past it, 429 with retry-after. No key, no cookies, open to every origin.
          </li>
        </ul>
        <p>
          Route by route, with what differs from Vestige and a curl for each: <Link href="/docs/vestige">migrating from the Vestige API</Link>.
        </p>

        <h3>Circulating supply</h3>
        <p>
          <code>GET {SUPPLY}/&lt;asset_id&gt;</code> answers the total, burned, locked, reserve and circulating supply of a token on the Terminal or launched on Qwoop, in base units and in whole tokens, with how each number is counted. For a site
          that wants a single number, add <code>?q=circulating</code> or <code>?q=total</code> and the answer is plain text.
        </p>
        <ul className="vg-list">
          <li>
            <b>Burned:</b> for a Qwoop launch, what sits in the BurnVault, an app with no way out. Not tracked for other tokens.
          </li>
          <li>
            <b>Reserve:</b> what the token&apos;s reserve address holds, as on the Market.
          </li>
          <li>
            <b>Locked and unsold:</b> for a Qwoop launch still on its curve, the creator&apos;s tokens locked until it graduates, and the tokens the curve has not sold yet. Token locks will count here once they are live, and only for tokens without a
            clawback.
          </li>
          <li>
            <b>Circulating</b> = total − burned − locked − reserve − unsold.
          </li>
        </ul>
        <p>
          The rest of the public API is in <Link href="/docs/api">the API docs</Link>. Questions, or an app that used the Vestige API? Tell us on <a href="https://t.me/qwoopfun">Telegram</a>.
        </p>
      </section>

      <p>
        Read <Link href="/risks">the risks</Link> before you trade.
      </p>
      <p className="vj-fine">Qwoop is not part of Vestige and has no ties to it. Data, not advice: anyone can create a token and a pool.</p>
    </main>
  )
}
