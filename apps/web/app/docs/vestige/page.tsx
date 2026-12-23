import type { Metadata } from 'next'
import Link from 'next/link'
import '../docs.css'
import '../api/api.css'
import './vestige.css'

export const metadata: Metadata = {
  title: 'Migrating from the Vestige API',
  description:
    "Vestige's API closes on 31 December 2026. Qwoop serves a read-only, Vestige v4-compatible API: change the base URL, keep your parsing. Route by route: what matches, what differs, which fields come back null, the limits and what is not covered.",
  alternates: { canonical: '/docs/vestige' },
}

const VESTIGE = 'https://api.vestigelabs.org'
const BASE = 'https://api.qwoop.fun/vestige/v4'
const ROOT_HOST = 'https://vestige.api.qwoop.fun'
const NODELY = 'https://vestleg.api.nodely.io'

// every number and rule below is read from apps/api/src/vestige.ts and apps/api/src/routes/vestige.ts
const RATE = 120
const HEAVY_RATE = 60
const MAX_IDS = 100
const MAX_LIMIT = 250
const MAX_OFFSET = '10,000'
const MAX_CANDLES = '1,500'
const USDC = 31566704

type Status = 'same' | 'partial'
type Route = { id: string; path: string; status: Status; what: string; params: string; differs: string[]; example: string }

const ROUTES: Route[] = [
  {
    id: 'price',
    path: '/assets/price',
    status: 'same',
    what: 'The price of each asset, per whole token, in ALGO or in USDC.',
    params: `asset_ids (up to ${MAX_IDS}; more answers Vestige's 406 "Too many assets"); denominating_asset_id = 0 (ALGO, default) | ${USDC} (USDC); network_id = 0`,
    differs: [
      'One row per asked id, in the order asked. An id we do not index comes back as price 0 and confidence 0, as Vestige answered an unknown id: check confidence before you trust a 0.',
      'USDC prices are the ALGO price times USD per ALGO from the deepest USDC/ALGO pool that holds at least 50,000 ALGO. When no pool is that deep the route answers 503 price_unavailable (never a stale guess).',
      'total_lockup is the token held by the pool the price comes from. For ALGO it is the ALGO in the pools we index, not Vestige\'s chain-wide figure.',
      'A malformed asset_ids answers 422 with the field that was wrong (Vestige answered 400 "Invalid asset list"). Both fail response.ok.',
    ],
    example: `curl "${BASE}/assets/price?asset_ids=0,${USDC},386192725&denominating_asset_id=${USDC}"`,
  },
  {
    id: 'assets',
    path: '/assets',
    status: 'same',
    what: "The ASA's parameters: name, ticker, decimals, total supply in base units, creator, manager, reserve, freeze, clawback and URL.",
    params: `asset_ids (up to ${MAX_IDS}); network_id = 0`,
    differs: [
      'Ids we have not read are left out of the array, so the answer can be shorter than the request.',
      'created_at is the launch time for tokens launched on Qwoop and null for other ASAs: we do not store the creation round. updated_at is when we last read the ASA.',
      'ALGO (id 0) is included, as Vestige listed it: 10 billion total supply, an empty creator.',
    ],
    example: `curl "${BASE}/assets?asset_ids=0,${USDC}"`,
  },
  {
    id: 'list',
    path: '/assets/list',
    status: 'partial',
    what: 'Asset rows (AssetDetailSerializer) with price now and 1 h, 1 d and 7 d ago, volume, swaps, TVL, supply and market cap, in Vestige\'s paginated shape.',
    params: `order_by = id (default) | rank | tvl | volume1h | volume1d | volume7d | swaps1h | swaps1d | swaps7d | price | market_cap | fully_diluted_market_cap | circulating_supply | total_supply; order_dir = desc (default) | asc; limit 1 to ${MAX_LIMIT} (50); offset up to ${MAX_OFFSET}; asset_ids; protocol_id; include_labels, exclude_labels; rank, tvl, market_cap, fully_diluted_market_cap and volume1d with __gt / __lt; denominating_asset_id; extended (accepted, same rows)`,
    differs: [
      'Same envelope: { count, results, extra: null, limit, offset, order_by, order_dir }, and the same default order as Vestige (id, newest first).',
      'A filter or an order we cannot honour answers 422 instead of a silently unfiltered list: created_at__gt and created_at__lt, labels other than 8 and 9, a protocol we do not index, an unknown order_by.',
      'rank is the position by TVL over the assets this API knows (ALGO first), not Vestige\'s own rank. labels are only 8 (blue chip, from Vestige\'s own list of 18 Dec 2026) and 9 (ALGO).',
      'Range filters are read in the asked denomination: tvl__gt=2000 with USDC means $2,000.',
    ],
    example: `curl "${BASE}/assets/list?order_by=tvl&order_dir=desc&limit=5&denominating_asset_id=${USDC}"`,
  },
  {
    id: 'search',
    path: '/assets/search',
    status: 'same',
    what: 'The same rows as the list, for assets whose name or ticker contains the query, or whose id is the query.',
    params: 'query (required, up to 64 characters); the list\'s paging, order, protocol and label parameters; denominating_asset_id',
    differs: ['Matching is a plain case-insensitive substring on name and ticker (or the exact asset id), over the assets this API knows.'],
    example: `curl "${BASE}/assets/search?query=usdc&order_by=rank&order_dir=asc&limit=5"`,
  },
  {
    id: 'candles',
    path: '/assets/{asset_id}/candles',
    status: 'partial',
    what: 'OHLC candles, oldest first, in ALGO or USDC (AssetCandleSerializer).',
    params: `interval in seconds = 60 | 300 | 900 | 3600 | 14400 | 86400, or a multiple of one of them (1800, 604800, ...), summed and aligned on the Unix epoch as Vestige aligned them; start (required) and end (default now), Unix seconds; up to ${MAX_CANDLES} candles a request; denominating_asset_id; volume_in_denominating_asset`,
    differs: [
      'volume is null by default. Vestige\'s default was the token amount traded, which we do not keep. Add volume_in_denominating_asset=true to get the volume in ALGO or in USD. For ALGO itself (id 0) the volume is in ALGO either way.',
      'confidence is the asset\'s confidence now (the same number /assets/price gives), repeated on every candle: it is not a per-candle measure.',
      `A range longer than ${MAX_CANDLES} candles answers 422 range_too_long (Vestige answered 406 "Too many candles"). An interval no kept span divides, such as 90, answers 422.`,
      'Candles go back as far as our indexer has read the pool: an older range comes back as an empty list. In USDC, each candle is divided by USDC\'s own close in the same span.',
    ],
    example: `curl "${BASE}/assets/${USDC}/candles?interval=3600&start=$(( $(date +%s) - 86400 ))&volume_in_denominating_asset=true"`,
  },
  {
    id: 'protocols',
    path: '/protocols  and  /protocols/{protocol_id}',
    status: 'partial',
    what: 'The DEXes this API indexes (ProtocolSerializer), with TVL in ALGO.',
    params: 'network_id = 0',
    differs: [
      'Three protocols, with the ids Vestige and Nodely use: 2 (Tinyman v2), 100 (Pact weighted pools) and 200 (Qwoop bonding curves). Vestige listed 17, including Tinyman v1, Pact v1 (id 3), Algofi, HumbleSwap and the liquid staking tokens; any id we do not index answers 404.',
      'tvl counts both sides of every pool, in ALGO. For Qwoop it is the ALGO held by the curves (one side: the curve\'s tokens are not a deposit).',
    ],
    example: `curl "${BASE}/protocols"`,
  },
  {
    id: 'networks',
    path: '/networks, /networks/{network_id}  and  /ping',
    status: 'same',
    what: 'Algorand mainnet as network 0, with the last round our indexer has read; /ping answers {} for health checks.',
    params: 'network_id = 0 (any other answers 404)',
    differs: ['network_block and blocks_behind are null: they would need a node request on every call. cache_updated_at says when the indexer last wrote.'],
    example: `curl "${BASE}/networks"`,
  },
]

const NULLS: [string, string][] = [
  ['views1h, views1d', 'Page views on Vestige: not tracked here.'],
  ['burn_lockup, vault_supply, vault_lockup', "Vestige's own lockup and vault measures."],
  ['description, replies, last_reply_at', 'Vestige community content: not stored.'],
  ['created_at (assets not launched on Qwoop)', 'The ASA creation time is not stored.'],
  ['burn_supply (assets not launched on Qwoop)', 'Burns are followed only for Qwoop launches (their BurnVault).'],
  ['circulating_supply, market_cap (ALGO)', 'The ALGO outside the protocol accounts is not read. total_supply is the fixed 10 billion.'],
  ['volume (candles, by default)', 'The token amount traded is not kept: ask for volume_in_denominating_asset=true.'],
  ['network_block, blocks_behind', 'Would need a node request per call.'],
]

const NOT_COVERED: [string, string][] = [
  ['/swap/v4 and its quotes, fees and transactions', 'No swap aggregator. Swaps on Qwoop are signed in the user\'s wallet on qwoop.fun.'],
  ['/pools, /swaps, /assets/{id}/history, /assets/{id}/composition', 'Not served. Our own API has per-token trades and pools: see the public API.'],
  ['/wallets/{address}/value and /pnl, /marks, /balances, /vaults', 'Not served.'],
  ['/notes, /notes/first, /notes/count, /protocols/volume, /usage', 'Not served.'],
  ['Assets without an ALGO pool on Tinyman v2 or Pact, or whose pool has not traded lately', 'Vestige listed about 17,000 assets. We list a token once its ALGO pool on Tinyman v2 (or on Pact, when it has none) has traded since 5 December 2026, when our indexer started, and Qwoop launches on their curve: /assets/list\'s count says how many right now. Any other asset comes back with price 0 and confidence 0.'],
  ['Other networks and denominations', 'Algorand mainnet only (network_id 0); prices in ALGO or USDC only.'],
]

const TOC: [string, string][] = [
  ['switch', 'Switch the base URL'],
  ['routes', 'Routes'],
  ['nulls', 'Null fields'],
  ['coverage', 'Coverage'],
  ['limits', 'Limits and caching'],
  ['errors', 'Errors'],
  ['not-covered', 'Not covered'],
  ['tools', 'Libraries and agents'],
  ['others', 'Other options'],
]

const SWITCH = `// before
const BASE = "${VESTIGE}"
// after
const BASE = "${BASE}"

const r = await fetch(\`\${BASE}/assets/price?asset_ids=0,${USDC}&denominating_asset_id=${USDC}\`)
const prices = await r.json() // [{ network_id, asset_id, denominating_asset_id, price, confidence, total_lockup }]`

const ROOT_NOTE = `new URL("/assets/price", "${BASE}")
// -> https://api.qwoop.fun/assets/price   (the path in the base is dropped)
new URL("/assets/price", "${ROOT_HOST}")
// -> ${ROOT_HOST}/assets/price
new URL("assets/price", "${BASE}/")
// -> ${BASE}/assets/price`

/** /docs/vestige: moving a client of the Vestige API (closing 31 Dec 2026) to Qwoop's compatible one. */
export default function VestigeMigrationPage() {
  return (
    <main className="dc">
      <header className="dc-hero">
        <p className="dc-kicker">Docs · Migrating from Vestige</p>
        <h1>
          Vestige&apos;s API closes on 31 Dec. <span>Change the base URL.</span>
        </h1>
        <p className="dc-sub">
          A read-only API with the paths, parameters and field names of Vestige&apos;s v4, for Algorand mainnet. No key, no sign-up. Below, route by route: what matches, what differs and what we do not cover.
        </p>
        <div className="dc-quick">
          <a href="#switch">
            <b>Base URL</b>
            <span>One line to change, with a test you can paste.</span>
          </a>
          <a href="#routes">
            <b>Route by route</b>
            <span>Parameters, differences and a working curl for each.</span>
          </a>
          <a href="#not-covered">
            <b>Not covered</b>
            <span>What this API does not serve, said up front.</span>
          </a>
        </div>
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
          <section id="switch" className="dc-sec">
            <h2>Switch the base URL</h2>
            <p>
              Vestige Labs closes its site, its API and its swap aggregator on 31 December 2026. If your bot, dashboard or wallet reads <code className="api-inline">{VESTIGE}</code>, point it here and keep your parsing: the answers have the field names
              and shapes of Vestige&apos;s v4 schemas.
            </p>
            <ul className="vd-bases" aria-label="Base URLs">
              <li className="vd-base">
                <span className="vd-tag vd-tag-old">Before</span>
                <code>{VESTIGE}</code>
              </li>
              <li className="vd-base">
                <span className="vd-tag vd-tag-live">Live</span>
                <code>{BASE}</code>
              </li>
              <li className="vd-base">
                <span className="vd-tag vd-tag-live">Live</span>
                <code>{ROOT_HOST}</code>
              </li>
            </ul>
            <pre className="api-code">{SWITCH}</pre>
            <p className="dc-honest">
              <b>Does your client build URLs from the host root?</b> If it calls <code className="api-inline">new URL(&quot;/assets/price&quot;, base)</code>, the <code className="api-inline">/vestige/v4</code> part of the base is dropped. Use{' '}
              <code className="api-inline">{ROOT_HOST}</code>: it serves the same API at the root of its own host, so a path with a leading slash still lands on it. Or keep the first base, write the path without its leading slash and end the
              base with one.
            </p>
            <pre className="api-code">{ROOT_NOTE}</pre>
            <p>
              <b>Generating a client?</b> The OpenAPI 3.1 description of exactly what is served here is at{' '}
              <a className="api-inline" href={`${ROOT_HOST}/openapi.json`}>
                {ROOT_HOST}/openapi.json
              </a>
              , with Vestige&apos;s serializer names and fields, so a client generated from Vestige&apos;s spec reads it unchanged. It says which fields are always null and which routes exist; any other path answers 404 with the list.
            </p>
          </section>

          <section id="routes" className="dc-sec">
            <h2>Routes</h2>
            <p>
              Every route is a <b>GET</b> under <code className="api-inline">{BASE}</code> and answers JSON, with ids and amounts as plain JSON numbers, as Vestige sent them. Each example below runs against production as it is.
            </p>
            <div className="vd-legend">
              <span className="vd-pill vd-same">Same shape</span> the response matches Vestige&apos;s schema; the notes say where a value means something different.
              <br />
              <span className="vd-pill vd-partial">Partial</span> the same shape, with some parameters or values not available.
            </div>
            <div className="api-routes">
              {ROUTES.map((r) => (
                <div key={r.id} id={`route-${r.id}`} className="api-route vd-route">
                  <p className="api-path">
                    <span className="api-get">GET</span>
                    <code>{r.path}</code>
                    <span className={`vd-pill ${r.status === 'same' ? 'vd-same' : 'vd-partial'}`}>{r.status === 'same' ? 'Same shape' : 'Partial'}</span>
                  </p>
                  <p className="api-what">{r.what}</p>
                  <p className="api-meta">
                    <b>Query</b> {r.params}
                  </p>
                  <ul className="dc-list vd-differs">
                    {r.differs.map((d) => (
                      <li key={d}>{d}</li>
                    ))}
                  </ul>
                  <pre className="api-code vd-example">{r.example}</pre>
                </div>
              ))}
            </div>
          </section>

          <section id="nulls" className="dc-sec">
            <h2>Fields that come back null</h2>
            <p>Every field of Vestige&apos;s schemas is present. A value we cannot fill honestly is null, never a guess. A client that reads these should handle null.</p>
            <div className="vd-table-wrap" tabIndex={0} role="region" aria-label="Fields that come back null">
              <table className="vd-table">
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Why</th>
                  </tr>
                </thead>
                <tbody>
                  {NULLS.map(([f, why]) => (
                    <tr key={f}>
                      <th scope="row">
                        <code>{f}</code>
                      </th>
                      <td>{why}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              The same list, with the meaning of every field we fill our own way (rank, confidence, tvl, total_lockup, labels), is in the API itself: <code className="api-inline">GET {BASE}/</code>.
            </p>
            <ul className="dc-list">
              <li>
                <b>confidence</b> is ours: r / (r + 100), where r is the ALGO side of the pool the price comes from (100 ALGO gives 0.5, 10,000 ALGO gives 0.99), at most 0.99. It falls when our reading of the reserves is over a day old, and by up to a quarter for a pool that has not traded for a long time. 0 with no price; 1 for an asset in itself. It is not a rating of the token.
              </li>
              <li>
                <b>bond_progress</b> is filled for Qwoop launches only: 0 to 1 along the bonding curve, 1 once the token has moved to its Tinyman pool.
              </li>
            </ul>
          </section>

          <section id="coverage" className="dc-sec">
            <h2>Coverage</h2>
            <ul className="dc-list">
              <li>
                <b>Tinyman v2</b> (protocol 2): every pool with at least 1 ALGO, traded lately or not: its reserves are read from the pool&apos;s own state a few times a day, and after every trade. Trades, volumes and candles start on 5 December 2026, when our indexer did. Pools against other tokens are not read.
              </li>
              <li>
                <b>Pact weighted pools</b> (protocol 100): 50/50 pools against ALGO. A token&apos;s Pact pool is used when it holds more than ten times the ALGO of its Tinyman v2 pool, or when it has no Tinyman pool with at least 50 ALGO. Pact&apos;s older pools are not read.
              </li>
              <li>
                <b>Qwoop bonding curves</b> (protocol 200): tokens launched on Qwoop before they move to Tinyman, priced from the curve.
              </li>
            </ul>
            <p>
              One row per asset, from the pool its price comes from. The data comes from our own indexer, a few seconds behind the chain: every answer carries <code className="api-inline">x-qwoop-last-round</code> and{' '}
              <code className="api-inline">x-qwoop-data-age-seconds</code>. For anything that moves money, read the chain itself.
            </p>
          </section>

          <section id="limits" className="dc-sec">
            <h2>Limits and caching</h2>
            <ul className="dc-list">
              <li>
                <b>{RATE} requests a minute</b> per client across all these routes, of which at most <b>{HEAVY_RATE}</b> to candles and search. An IPv6 client counts by its /64. Past it: 429 with <code className="api-inline">retry-after</code>.
                Every answer carries <code className="api-inline">x-ratelimit-limit</code>, <code className="api-inline">x-ratelimit-remaining</code> and <code className="api-inline">x-ratelimit-reset</code> for the tighter of the two counters.
              </li>
              <li>
                <b>Cached for a few seconds</b> at the edge (prices 5 s, lists and candles 10 s, protocols 30 s). A candle range that ended more than a day ago is cached for a day: it never changes. Polling faster than that gets nothing new.
              </li>
              <li>
                <b>Open to every site</b> for GET (CORS <code className="api-inline">*</code>), with no cookies: the answer is the same for everyone. No key is needed; an <code className="api-inline">x-api-key</code> header is allowed and ignored.
              </li>
              <li>A trailing slash redirects (307) to the path without it, as on Vestige.</li>
            </ul>
          </section>

          <section id="errors" className="dc-sec">
            <h2>Errors</h2>
            <ul className="dc-list">
              <li>
                <b>422</b> for a bad parameter, in FastAPI&apos;s shape as Vestige sent it: <code className="api-inline">{'{ "detail": [{ "loc": ["query", "limit"], "msg": "...", "type": "..." }] }'}</code>, plus <code className="api-inline">error</code>.
              </li>
              <li>
                <b>406</b> <code className="api-inline">{'{ "detail": "Too many assets" }'}</code> past {MAX_IDS} asset ids, as on Vestige.
              </li>
              <li>
                <b>404</b> for a route we do not serve, with <code className="api-inline">supported</code>: the list of routes that are.
              </li>
              <li>
                <b>503</b> with <code className="api-inline">retry-after</code> when the database is busy or no USDC rate is available. Never cached: try again.
              </li>
            </ul>
          </section>

          <section id="not-covered" className="dc-sec">
            <h2>What is not covered</h2>
            <p>If your client depends on one of these, this API is not a drop-in for it.</p>
            <div className="vd-table-wrap" tabIndex={0} role="region" aria-label="What is not covered">
              <table className="vd-table">
                <thead>
                  <tr>
                    <th scope="col">Vestige feature</th>
                    <th scope="col">Here</th>
                  </tr>
                </thead>
                <tbody>
                  {NOT_COVERED.map(([f, here]) => (
                    <tr key={f}>
                      <th scope="row">{f}</th>
                      <td>{here}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="tools" className="dc-sec">
            <h2>Libraries and agent tools</h2>
            <ul className="dc-list">
              <li>
                <b>GoPlausible vestige-mcp</b> joins the base and the path as strings: set <code className="api-inline">VESTIGE_API_URL={BASE}</code>. Its asset, price, search, candle, protocol and network tools work; its pool, vault, balance, note,
                swap, history and composition tools do not.
              </li>
              <li>
                <b>VibeKit&apos;s vestige plugin</b> takes a base URL (<code className="api-inline">vestigePlugin(baseUrl)</code>) but builds URLs from the host root, so it needs <code className="api-inline">{ROOT_HOST}</code>. Its price
                history tool also needs a candle volume: it should ask for <code className="api-inline">volume_in_denominating_asset=true</code>.
              </li>
              <li>
                <b>Your own code:</b> search it for <code className="api-inline">api.vestigelabs.org</code>; most clients keep the base URL in one constant.
              </li>
            </ul>
          </section>

          <section id="others" className="dc-sec">
            <h2>Other options</h2>
            <p>
              You have more than one way off Vestige. <b>Nodely</b> runs an API of the same shape at <code className="api-inline">{NODELY}</code>, including pools, swaps and an aggregator that this API does not serve. Running more than one
              source and comparing them is a good idea for anything that moves money.
            </p>
            <p>
              Our own API at <Link href="/docs/api">api.qwoop.fun/v1</Link> has more for tokens on Qwoop: trades, holders, circulating supply and quotes. People who used Vestige&apos;s site rather than its API can start at{' '}
              <Link href="/vestige">the Vestige page</Link>.
            </p>
            <p>
              An app that used the Vestige API and does not work here? Tell us in <a href="https://t.me/qwoopfun">Telegram</a> or open an issue on{' '}
              <a href="https://github.com/qwoopfun/qwoop/issues">GitHub</a>. Qwoop is not part of Vestige and has no ties to it. Data, not advice.
            </p>
          </section>
        </article>
      </div>
    </main>
  )
}
