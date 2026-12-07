import type { Metadata } from 'next'
import Link from 'next/link'
import '../docs.css'
import './api.css'

export const metadata: Metadata = {
  title: 'Public API',
  description:
    'The Qwoop public API: read every launch, trade, candle, holder and quote, and every token on the Terminal, as JSON. No key, free, for bots, dashboards and apps.',
}

const BASE = 'https://api.qwoop.fun/v1'

type Endpoint = { path: string; what: string; params?: string; returns: string }

// every route and parameter below is read from apps/api/src/routes (public.ts, market.ts, stats.ts)
const GROUPS: { id: string; title: string; intro: string; routes: Endpoint[] }[] = [
  {
    id: 'launches',
    title: 'Launches',
    intro: 'Tokens launched on Qwoop: the Window, the curve and the ones that graduated to Tinyman. A launch is named by its factory and its launch id; the current factory is the default.',
    routes: [
      {
        path: '/launches',
        what: 'The launch list.',
        params: 'sort = new | trending | mcap | window | graduating | graduated | last_trade (default new); limit 1 to 100 (30); offset up to 5,000; q (name or ticker); creator (an address); spark = 5m | 1h | 6h | 24h',
        returns: '{ indexedRound, launches: [{ factoryAppId, launchId, assetId, name, ticker, url, creator, status, price, marketCap, progressBps, volume24h, trades, holders, lastTradeAt, poolAddress, … }] }',
      },
      { path: '/launches/:launchId', what: 'One launch, in full.', params: 'factory (optional)', returns: 'the launch, with its curve, its Window and its fees' },
      {
        path: '/launches/:launchId/trades',
        what: 'Its trades, newest first.',
        params: 'limit 1 to 200 (50); beforeRound or sinceRound; trader (an address); factory',
        returns: '{ trades: [{ txid, eventIndex, round, offset, time, trader, side, algo, tokens, price, phase, via }] }',
      },
      {
        path: '/launches/:launchId/candles',
        what: 'Price candles.',
        params: 'span = 1m | 5m | 15m | 1h | 4h | 1d (5m); from, to (unix seconds); limit 1 to 1,500 (500); factory',
        returns: '{ span, candles: [{ t, o, h, l, c, v, buys, sells }] }',
      },
      { path: '/launches/:launchId/holders', what: 'The biggest holders.', params: 'limit 1 to 100 (20); factory', returns: '{ supply, holders: [...] }' },
      { path: '/launches/:launchId/theses', what: 'The notes buyers left with their trade.', params: 'minAlgo in microAlgo (10 ALGO); limit 1 to 100 (50); factory', returns: '{ theses: [{ txid, author, kind, body, algo, tokens, round, time }] }' },
      {
        path: '/quote',
        what: 'What a buy or a sell on the curve would give, from the same math the contract runs.',
        params: 'launchId; side = buy | sell; amount (microAlgo for a buy, base units for a sell); factory',
        returns: '{ phase, side, algoIn, tokensOut, algoSpent, refund, fee, completesCurve, exact }',
      },
      { path: '/assets/:assetId', what: 'The launch behind an asset id, when it was launched on Qwoop.', returns: '{ launchId, factoryAppId }' },
      { path: '/creators/:address', what: "A creator's launches.", returns: 'the launches that address created' },
      { path: '/accounts/:address/positions', what: "A wallet's positions in Qwoop launches.", returns: 'what it holds and what it paid' },
    ],
  },
  {
    id: 'terminal',
    title: 'Terminal',
    intro: 'Every Algorand token with a Tinyman v2 pool against ALGO (or, when it has none, a Pact pool), whoever launched it, from the trades the Terminal has read.',
    routes: [
      {
        path: '/market/tokens',
        what: 'The token list.',
        params: 'sort = trending | volume | new | gainers | liquidity (trending); limit 1 to 100 (50); offset up to 5,000; q (name, ticker or asset id); minLiquidity in ALGO; kind = all | memes',
        returns: '{ sort, algoUsd, alarm, tokens: [{ assetId, pool, amm, name, unitName, decimals, price, change24hBps, liquidityAlgo, reserveAlgo, reserveAsset, volume24hAlgo, trades24h, traders24h, flags, verified, qwoop, … }] }',
      },
      { path: '/market/tokens/:assetId', what: 'One token, with its links.', returns: '{ token, algoUsd, alarm }' },
      {
        path: '/market/tokens/:assetId/trades',
        what: 'Its trades, newest first (kept 30 days).',
        params: 'limit 1 to 200 (50); beforeRound; trader (an address)',
        returns: '{ trades: [{ txid, eventIndex, round, offset, time, trader, side, algo, tokens, price, via }] }',
      },
      { path: '/market/tokens/:assetId/candles', what: 'Price candles.', params: 'span, from, to, limit, as for a launch', returns: '{ span, candles: [{ t, o, h, l, c, v, buys, sells }] }' },
      { path: '/market/tokens/:assetId/holders', what: 'The biggest holders, read from the chain (30 requests a minute).', returns: '{ decimals, complete, top10Bps, outsideReserve, holders: [{ address, amount, bps, label }] }' },
      { path: '/market/algo-usd', what: 'USD per ALGO, from the deepest USDC/ALGO pool.', returns: '{ algoUsd }' },
      {
        path: '/creator-trades',
        what: 'Trades made by the wallet that created each token: on Qwoop launches (every phase) and on every other Terminal token, newest first. A creator can also trade from other wallets, which this cannot see.',
        params: 'sinceRound (only later rounds); limit 1 to 100 (50)',
        returns: '{ trades: [{ source, txid, round, time, creator, side, phase, algo, tokens, assetId, name, ticker, decimals, supply, launchId, heldAfter }] } (heldAfter: on a Qwoop launch, what the creator wallet bought minus what it sold)',
      },
    ],
  },
  {
    id: 'platform',
    title: 'Platform',
    intro: 'Totals and health.',
    routes: [
      { path: '/platform', what: 'Launches, trades, volume, fees, the buyback and burn, and the contract ids.', returns: '{ launches, graduated, trades, volume, feesToCreators, feesToPlatform, buyback: { pokes, spent, burned, treasuryCut }, apps, … }' },
      { path: '/status', what: 'How far the indexer is behind the chain, and whether anything is paused.', returns: '{ indexedRound, chainRound, lagRounds, heartbeatAgeSeconds, tinymanAlarm, paused, … }' },
    ],
  },
]

const TOC: [string, string][] = [
  ['basics', 'Basics'],
  ['numbers', 'Numbers'],
  ...GROUPS.map((g): [string, string] => [g.id, g.title]),
  ['limits', 'Limits'],
  ['trading', 'Trading'],
]

const CURL = `curl "${BASE}/market/tokens?sort=volume&limit=5"`
const FETCH = `const r = await fetch("${BASE}/launches?sort=trending&limit=10")
const { launches } = await r.json()
for (const l of launches) console.log(l.ticker, l.price, "ALGO")`

/** /docs/api: the public API, read only, no key. */
export default function ApiDocsPage() {
  return (
    <main className="dc">
      <header className="dc-hero">
        <p className="dc-kicker">Docs · Public API</p>
        <h1>
          Build on Qwoop, <span>no key needed.</span>
        </h1>
        <p className="dc-sub">Every launch, trade, candle, holder and quote, and every token on the Terminal, as JSON. Free and read only: for bots, dashboards, alerts and apps.</p>
      </header>

      <div className="dc-body">
        <nav className="dc-toc" aria-label="On this page">
          <p>On this page</p>
          <ol>
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ol>
        </nav>

        <article className="dc-main">
          <section id="basics" className="dc-sec">
            <h2>Basics</h2>
            <p>
              Every route is a <b>GET</b> under <code className="api-inline">{BASE}</code> and answers JSON. No sign-up and no key. Call it from a server, a bot or a web page on any site: reads are open to every origin.
            </p>
            <pre className="api-code">{CURL}</pre>
            <pre className="api-code">{FETCH}</pre>
            <p>
              The data comes from our indexer, which reads the chain a few seconds behind the tip (<code className="api-inline">/status</code> says how far). The contracts are the source of truth: for anything that moves money, read the chain itself.
            </p>
          </section>

          <section id="numbers" className="dc-sec">
            <h2>Numbers</h2>
            <ul className="dc-list">
              <li>
                <b>Amounts are strings</b>, so nothing is lost past JavaScript&apos;s safe integers: ALGO in microAlgo (1 ALGO = 1,000,000), tokens in base units (divide by 10^decimals).
              </li>
              <li>
                <b>Prices</b> are in ALGO per whole token, as decimal strings. A few totals are in whole ALGO too, with a decimal point (marketCap, volume24hAlgo); a whole number with no point is microAlgo (volume,
                liquidityAlgo, reserveAlgo).
              </li>
              <li>
                <b>Times</b> are unix seconds; <b>rounds</b> are Algorand rounds, as strings. <b>Bps</b> fields are basis points (100 = 1%).
              </li>
            </ul>
          </section>

          {GROUPS.map((g) => (
            <section key={g.id} id={g.id} className="dc-sec">
              <h2>{g.title}</h2>
              <p>{g.intro}</p>
              <div className="api-routes">
                {g.routes.map((r) => (
                  <div key={r.path} className="api-route">
                    <p className="api-path">
                      <span className="api-get">GET</span>
                      <code>{r.path}</code>
                    </p>
                    <p className="api-what">{r.what}</p>
                    {r.params && (
                      <p className="api-meta">
                        <b>Query</b> {r.params}
                      </p>
                    )}
                    <p className="api-meta">
                      <b>Returns</b> <code>{r.returns}</code>
                    </p>
                  </div>
                ))}
              </div>
            </section>
          ))}

          <section id="limits" className="dc-sec">
            <h2>Limits</h2>
            <ul className="dc-list">
              <li>
                <b>300 requests a minute</b> per IP address (an IPv6 address counts by its /64). Past it the API answers <b>429</b> for the rest of the minute. Holder reads on the Terminal: 30 a minute.
              </li>
              <li>
                Answers are cached for a few seconds, the same as what the site shows. Polling a route faster than every 2 to 5 seconds gets you nothing new.
              </li>
              <li>
                Unknown launches and tokens answer 404; a bad parameter answers 400 with <code className="api-inline">issues</code>, which say what was wrong.
              </li>
              <li>New fields can appear at any time. If a route or a field has to change, we say so in our Telegram first.</li>
            </ul>
          </section>

          <section id="trading" className="dc-sec">
            <h2>Trading</h2>
            <p>
              The API above only reads. Trades are signed in the user&apos;s own wallet on <Link href="/market">qwoop.fun</Link>, which checks every transaction before the wallet opens. The contracts are public: anyone can call them
              directly, with the ids on the <Link href="/docs#contracts">main docs page</Link>.
            </p>
            <p>
              Building something with the API? Show us in our <a href="https://t.me/qwoopfun">Telegram</a>. Data, not advice: anyone can create a token, so read the <Link href="/risks">risks</Link>.
            </p>
          </section>
        </article>
      </div>
    </main>
  )
}
