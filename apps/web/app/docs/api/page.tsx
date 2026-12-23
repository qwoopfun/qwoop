import type { Metadata } from 'next'
import Link from 'next/link'
import '../docs.css'
import './api.css'
import { embedSnippet } from '@/lib/embed'

export const metadata: Metadata = {
  title: 'Public API',
  description:
    'The Qwoop public API: read every launch, trade, candle, holder and quote, and every token on the Terminal, as JSON. No key, free, for bots, dashboards and apps.',
}

const BASE = 'https://api.qwoop.fun/v1'

type Endpoint = { path: string; what: string; params?: string; returns: string }

/** The Vestige-compatible routes live under their own base, not /v1. */
const VESTIGE_BASE = 'https://api.qwoop.fun/vestige/v4'

// every route and parameter below is read from apps/api/src/routes (public.ts, market.ts, stats.ts, tx.ts)
const GROUPS: { id: string; title: string; intro: string; base?: string; routes: Endpoint[] }[] = [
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
      { path: '/launches/:launchId/holders', what: 'The biggest holders. locked is the launch lock until graduation; inLocker is what the holder put in the Qwoop Locker (locks not withdrawn yet, past their date or not), counted in total.', params: 'limit 1 to 100 (20); factory', returns: '{ supply, holders: [{ address, kind, wallet, locked, inLocker, total, bps, … }] }' },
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
    intro: 'Every Algorand token with a funded Tinyman v2 or Pact pool against ALGO, whoever launched it, one row per token: the pool its price comes from. Reserves are read after every trade and a few times a day from the pool itself; trades, volumes and candles start on 5 December 2026.',
    routes: [
      {
        path: '/market/tokens',
        what: 'The token list.',
        params: 'sort = trending | volume | new | gainers | liquidity (trending); limit 1 to 100 (50); offset up to 5,000; q (name, ticker or asset id); minLiquidity in ALGO; kind = all | memes; ids (up to 200 asset ids, comma separated: only those tokens, any pool size, limit up to 200)',
        returns: '{ sort, algoUsd, alarm, tokens: [{ assetId, pool, amm, name, unitName, decimals, price, change24hBps, liquidityAlgo, reserveAlgo, reserveAsset, volume24hAlgo, trades24h, traders24h, marketCapAlgo, marketCapHidden, firstTradeAt, lastTradeAt, reservesReadAt, flags, verified, qwoop, … }] }. lastTradeAt is null for a pool nobody has traded since 5 December 2026; firstTradeAt also for one older than our first read of every pool. marketCapHidden says why marketCapAlgo is null: thin_pool (under 50 ALGO in the pool) or beyond_pool (over 10,000 times the ALGO in the pool)',
      },
      { path: '/market/tokens/:assetId', what: 'One token, with its links.', returns: '{ token, algoUsd, alarm }' },
      {
        path: '/market/tokens/:assetId/trades',
        what: 'Its trades, newest first (kept 30 days).',
        params: 'limit 1 to 200 (50); beforeRound; trader (an address)',
        returns: '{ trades: [{ txid, eventIndex, round, offset, time, trader, side, algo, tokens, price, via }] }',
      },
      { path: '/market/tokens/:assetId/candles', what: 'Price candles.', params: 'span, from, to, limit, as for a launch', returns: '{ span, candles: [{ t, o, h, l, c, v, buys, sells }] }' },
      {
        path: '/market/tokens/:assetId/holders',
        what: 'The biggest holders, read from the chain (30 requests a minute). Tokens in the Qwoop Locker count for the wallet that locked them (locked), and a Qwoop launch\'s tokens not claimed yet count for their buyer (inApp: curve tokens and the creator\'s launch lock). Note: on /launches/:launchId/holders, locked is the launch lock and inLocker the Qwoop Locker. label is pool, reserve, burn, contract, locker (Locker tokens outside any lock), orders (open limit orders) or creator; top10Bps counts wallets, open orders and the creator. stale is true when the locks could not be read as of the chain list\'s round: what the Locker and the launch contract hold is then added to top10Bps (a share never lower than the truth); the answer is kept 5 seconds while Qwoop\'s indexer catches up, otherwise as long as the list.',
        returns: '{ decimals, complete, stale, top10Bps, outsideReserve, holders: [{ address, amount, locked, inApp, bps, label }] }',
      },
      {
        path: '/supply/:assetId',
        what: 'Total, burned, locked, reserve and circulating supply of a token on the Terminal or launched on Qwoop, with how each number is counted (60 requests a minute).',
        params: 'q = circulating | total | burned | locked: the one number in whole tokens, as plain text',
        returns: '{ assetId, decimals, total, burned, locked, reserve, unsold, circulating, whole: { … }, method: { … } } (base units as strings; null when not tracked)',
      },
      {
        path: '/tx/quote',
        what: 'What a buy or a sell on the Terminal would give now, through the same pools and the same split as a real trade, after the Terminal\'s base 1% fee (20 requests a minute). An estimate, not an order: nothing is reserved, and the wallet shows the exact amount. 422 when the Terminal would refuse the trade (no pool, too thin, or a price move past 50%).',
        params: 'assetId; side = buy | sell; amount in base units (microALGO for a buy, the token\'s base units for a sell)',
        returns: '{ assetId, side, amountIn, out, terminalFee, terminalFeeBps, venue (tinyman | pact | split), split, priceImpactBps, tinymanBuysPaused, exact: false, note }',
      },
      { path: '/market/algo-usd', what: 'USD per ALGO, from the deepest USDC/ALGO pool.', returns: '{ algoUsd }' },
      {
        path: '/creator-trades',
        what: 'Trades made by the wallet that created each token: on Qwoop launches (every phase) and on every other Terminal token, newest first. A creator can also trade from other wallets, which this cannot see.',
        params: 'sinceRound (only later rounds); limit 1 to 100 (50)',
        returns: '{ trades: [{ source, txid, round, time, creator, side, phase, algo, tokens, assetId, name, ticker, decimals, supply, launchId, heldAfter }] } (heldAfter: on a Qwoop launch, what the creator wallet bought minus what it sold)',
      },
      {
        path: '/trades/recent',
        what: 'The newest trades made on Qwoop: buys and sells on every launch, Window deposits, and Terminal swaps of other tokens that went through Qwoop. Newest first; hidden tokens left out.',
        params: 'limit 1 to 30 (12)',
        returns: '{ trades: [{ source, txid, round, time, trader, side (buy, sell or window), algo, assetId, name, ticker, imageCid, logo, launchId, factoryAppId }] }',
      },
    ],
  },
  {
    id: 'vestige',
    title: 'Vestige-compatible',
    base: VESTIGE_BASE,
    intro:
      "For apps that read the Vestige API, which closes on 31 December 2026: the same paths, parameters and field names as Vestige's v4 schemas, for Algorand mainnet (network_id 0), the tokens on the Terminal and Qwoop launches on their curve. Fields we do not hold come as null; the list is at GET / under this base. 120 requests a minute per client across these routes, of which 60 to candles and search.",
    routes: [
      { path: '/assets', what: 'Assets by id.', params: 'asset_ids (up to 100); network_id = 0', returns: '[{ network_id, id, name, ticker, decimals, total_supply, url, creator, manager, reserve, freeze, clawback, created_at, updated_at }]' },
      { path: '/assets/price', what: 'Prices per whole token, one row per asked id (an id we do not index: price 0, confidence 0).', params: 'asset_ids (up to 100); denominating_asset_id = 0 (ALGO) | 31566704 (USDC)', returns: '[{ network_id, asset_id, denominating_asset_id, price, confidence, total_lockup }]' },
      {
        path: '/assets/list',
        what: 'Asset rows with prices then and now, volume, swaps, TVL, supply and market cap.',
        params: 'order_by = id (default) | rank | tvl | volume1h | volume1d | volume7d | swaps1h | swaps1d | swaps7d | price | market_cap | fully_diluted_market_cap | circulating_supply | total_supply; order_dir = desc (default) | asc; limit 1 to 250 (50); offset up to 10,000; asset_ids; protocol_id = 2 | 100 | 200; include_labels, exclude_labels (8, 9); rank, tvl, market_cap, fully_diluted_market_cap, volume1d with __gt / __lt; denominating_asset_id',
        returns: '{ count, results: [AssetDetail], extra, limit, offset, order_by, order_dir }',
      },
      { path: '/assets/search', what: 'The same rows, by name, ticker or asset id.', params: 'query (up to 64 characters); the list parameters', returns: '{ count, results, extra, limit, offset, order_by, order_dir }' },
      {
        path: '/assets/:asset_id/candles',
        what: 'Price candles.',
        params: 'interval = 60 | 300 | 900 | 3600 | 14400 | 86400 seconds, or a multiple of one; start, end (unix seconds; up to 1,500 candles); denominating_asset_id; volume_in_denominating_asset (volume is null without it)',
        returns: '[{ network_id, asset_id, interval, denominating_asset_id, timestamp, open, high, low, close, volume, confidence }]',
      },
      { path: '/protocols', what: 'The DEXes indexed here: Tinyman v2 (2), Pact weighted (100), Qwoop curves (200), with TVL in ALGO. /protocols/:protocol_id for one.', returns: '[{ id, active, name, type, version, url, tvl }]' },
      { path: '/networks', what: 'Algorand mainnet, with the last round read.', returns: '[{ id, name, stage, block, network_block, blocks_behind, cache_updated_at, cache_seconds }]' },
      { path: '/ping', what: 'Health check.', returns: '{}' },
    ],
  },
  {
    id: 'control',
    title: 'Who controls an asset',
    intro: 'An ASA’s manager can reassign or clear its manager, reserve, freeze and clawback addresses. Every change since creation, read from the chain, for every token on the Terminal. An address that was cleared can never be set again.',
    routes: [
      { path: '/assets/:assetId/control', what: 'Current control addresses and every change with its transaction, newest first. complete is false while the history is still being indexed.', returns: '{ assetId, now: { creator, manager, reserve, freeze, clawback, defaultFrozen, destroyed }, complete, changes: [{ field, from, to, final, round, time, txid, sender }], used: null | { complete, freezes, unfreezes, clawbacks, byContract, clawedBack, walletsFrozen, walletsFrozenNow, first, last, latest: [{ kind, wallet, to, amount, byContract, time, txid }] } }' },
      { path: '/control/uses', what: 'Every token whose freeze or clawback was used, latest first: how many times, on how many wallets, and how many are frozen now. byContract: executed by a smart contract, not signed directly. Refreshed every 6 hours; used.readAt says when.', params: 'limit (up to 200)', returns: '{ assets: [{ assetId, name, unitName, decimals, now: { freeze, clawback, defaultFrozen }, used }] }' },
      { path: '/real-assets', what: 'Real-world assets on Algorand: who issues each, what it represents, whether it is still redeemed, and the sources. From the chain: circulating supply, control addresses and freeze history.', returns: '{ assets: [{ assetId, kind, issuer, stands, status: active | ending | ended, note, idSource, factsUrl, checkedOn, chain: { circulating, now, lastChange, pool, used } | null }] }' },
      { path: '/control/changes', what: 'The latest changes over every token.', params: 'limit (up to 100); beforeRound', returns: '{ changes: [{ assetId, name, unitName, field, from, to, final, round, time, txid, sender }] }' },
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

const EMBED = embedSnippet('31566704', { theme: 'dark', view: 'card', ref: null })

const TOC: [string, string][] = [
  ['basics', 'Basics'],
  ['numbers', 'Numbers'],
  ...GROUPS.map((g): [string, string] => [g.id, g.title]),
  ['agents', 'AI agents'],
  ['stream', 'Event stream'],
  ['embed', 'Embed a token'],
  ['limits', 'Limits'],
  ['trading', 'Trading'],
]

const CURL = `curl "${BASE}/market/tokens?sort=volume&limit=5"`
const FETCH = `const r = await fetch("${BASE}/launches?sort=trending&limit=10")
const { launches } = await r.json()
for (const l of launches) console.log(l.ticker, l.price, "ALGO")`

const MCP_CONFIG = `{
  "mcpServers": {
    "qwoop": { "type": "http", "url": "https://api.qwoop.fun/mcp" }
  }
}`

const STREAM = `const es = new EventSource("https://api.qwoop.fun/v1/stream?topics=launch,trade&minAlgo=50")
es.addEventListener("launch.created", (e) => console.log("new launch", JSON.parse(e.data).data.url))
es.addEventListener("trade", (e) => {
  const { data } = JSON.parse(e.data)
  console.log(data.unitName, data.side, data.algo, "ALGO", data.venue)
})
es.addEventListener("reset", () => { /* too far behind: read /v1/trades/recent again */ })`

const STREAM_EVENT = `event: trade
id: 912345-48121
data: {"v":1,"type":"trade","round":51234567,"ts":"2026-12-21T18:00:04.000Z","txid":"…",
  "data":{"assetId":"3802719869","name":"Qwoop","unitName":"QWOOP","decimals":6,"side":"buy",
  "algo":"50","tokens":"82411.25","priceAlgo":"0.000606713","venue":"tinyman_v2",
  "viaQwoopTerminal":true,"trader":"…","isCreator":false,"url":"https://qwoop.fun/m/3802719869"}}`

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
              {g.base && (
                <p>
                  Base: <code className="api-inline">{g.base}</code>. Route by route, with what differs from Vestige: <Link href="/docs/vestige">migrating from Vestige</Link>. OpenAPI 3.1:{' '}
                  <a href={`${g.base}/openapi.json`}>openapi.json</a>.
                </p>
              )}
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

          <section id="agents" className="dc-sec">
            <h2>AI agents</h2>
            <p>
              An MCP server at <code className="api-inline">https://api.qwoop.fun/mcp</code> (Streamable HTTP, no key, read only) gives an agent the same data as tools: search tokens, one token, prices, price history, top holders, supply, a swap estimate, Qwoop launches
              and Qwoop&apos;s totals. Every amount comes in whole units as a plain decimal string, and nothing it offers can sign or send a transaction: the swap estimate comes with a link to the token&apos;s page with the trade filled in (for example <code className="api-inline">?side=buy&amp;amount=25</code>), where the person checks it and signs in their own wallet. 60 requests a minute.
            </p>
            <pre className="api-code">{MCP_CONFIG}</pre>
            <p>
              For agents that read the web: <a href="/llms.txt">llms.txt</a>. Moving a codebase off Vestige: <a href="/skills/vestige-migration/SKILL.md">a skill</a> that finds the base URL, swaps it and checks what differs.
            </p>
          </section>

          <section id="stream" className="dc-sec">
            <h2>Event stream</h2>
            <p>
              <code className="api-inline">GET https://api.qwoop.fun/v1/stream</code> is a real-time stream of on-chain events (Server-Sent Events), for bots that would otherwise poll. Confirmed on-chain events only: no mempool and no
              priority lane, so a client of the stream sees a trade when the site does. No key.
            </p>
            <ul className="dc-list">
              <li>
                <b>Events:</b> <code className="api-inline">launch.created</code>, <code className="api-inline">launch.window_settled</code>, <code className="api-inline">launch.curve_completed</code>,{' '}
                <code className="api-inline">launch.graduated</code>, <code className="api-inline">trade</code> (Qwoop&apos;s curves, and every swap the Terminal indexes on Tinyman v2 and Pact from 5 ALGO),{' '}
                <code className="api-inline">creator.trade</code> (a token&apos;s creator buying or selling it, with the same txid as its trade), <code className="api-inline">lock.created</code>,{' '}
                <code className="api-inline">lock.extended</code>, <code className="api-inline">lock.unlocked</code>, <code className="api-inline">asset.changed</code> (an ASA&apos;s manager, reserve, freeze or clawback moved or was dropped, or the asset destroyed), and{' '}
                <code className="api-inline">reset</code>. A swap made inside a contract call has its place in <code className="api-inline">inner</code>, next to the <code className="api-inline">txid</code> an explorer finds.
              </li>
              <li>
                <b>Filters:</b> <code className="api-inline">topics</code> = launch, trade, creator, lock, asset (all by default); <code className="api-inline">assets</code>, up to 50 asset ids;{' '}
                <code className="api-inline">minAlgo</code>, the smallest trade sent: 25 ALGO by default and at least 10 for every token, down to 5 when you name the assets.
              </li>
              <li>
                <b>Missed events:</b> every event has an id. A client that reconnects with <code className="api-inline">Last-Event-ID</code> (EventSource does it by itself; or{' '}
                <code className="api-inline">?lastEventId=</code>) gets what it missed, up to 2 hours and 1,000 events back. Further than that it gets <code className="api-inline">reset</code>, with the current round: read the REST
                routes again, then carry on. Between events, <code className="api-inline">ping</code> only brings a newer id, so a quiet filter does not fall behind: a client that keeps the id itself should take it from there too.
              </li>
              <li>
                Amounts are whole units as plain decimal strings and asset ids are strings, as on the MCP server. A stream ends after about 14 minutes and the client reconnects with its last id, losing nothing. 3 streams per IP
                address.
              </li>
            </ul>
            <pre className="api-code">{STREAM}</pre>
            <pre className="api-code">{STREAM_EVENT}</pre>
          </section>

          <section id="embed" className="dc-sec">
            <h2>Embed a token</h2>
            <p>
              A card with a token&apos;s price, 7-day chart, liquidity and who controls it, for any website: one <code className="api-inline">&lt;iframe&gt;</code>, no key. It runs no JavaScript and never connects a wallet; its button opens Qwoop in a new
              tab. <Link href="/embed">Build yours</Link>.
            </p>
            <pre className="api-code">{EMBED}</pre>
            <p className="fine">
              Options: <code className="api-inline">theme=dark|light</code>, <code className="api-inline">view=card|line</code>, <code className="api-inline">ref=</code> your referral code. Do not enable allow-scripts: the card runs no JavaScript. If you write your own sandbox attribute, keep allow-popups, or its button cannot open Qwoop.
            </p>
          </section>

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
