import { ImageService } from './images.js'
import { NameService } from './names.js'
import { imagesRoutes, walletFunded } from './routes/images.js'
import { namesRoutes } from './routes/names.js'
import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import websocket from '@fastify/websocket'
import { type QwoopDb, currentFactory } from '@qwoop/db'
import type { PactIds } from '@qwoop/market'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { ZodError } from 'zod'
import { clientIp, hasOriginSecret, ipGroup } from './ip.js'
import { toJson } from './json.js'
import type { chainFacts } from './stats.js'
import { SESSION_COOKIE } from './session.js'
import { authRoutes } from './routes/auth.js'
import { callsMeRoutes, callsRoutes } from './routes/calls.js'
import { scheduledRoutes } from './routes/scheduled.js'
import { verifyRoutes } from './routes/verify.js'
import { competitionRoutes } from './routes/competition.js'
import { governanceRoutes } from './routes/governance.js'
import { leaderboardRoutes } from './routes/leaderboard.js'
import { linksRoutes } from './routes/links.js'
import { meRoutes } from './routes/me.js'
import { profilesRoutes } from './routes/profiles.js'
import { profileRoutes } from './routes/profile.js'
import { burnsRoutes } from './routes/burns.js'
import { marketRoutes } from './routes/market.js'
import { publicRoutes } from './routes/public.js'
import { referralsRoutes } from './routes/referrals.js'
import { rewardsRoutes } from './routes/rewards.js'
import { statsRoutes } from './routes/stats.js'
import { supplyRoutes } from './routes/supply.js'
import { vestigeRoutes } from './routes/vestige.js'
import { riskRoutes } from './routes/risk.js'
import type { RiskService } from './risk.js'
import { RewardsService, RewardsSet } from './rewards.js'
import { txRoutes } from './routes/tx.js'
import { fundRoutes } from './routes/fund.js'
import type { SideShift } from './sideshift.js'
import type { FactoryVersions } from './factories.js'
import { locksRoutes } from './routes/locks.js'
import { controlRoutes } from './routes/control.js'
import { realRoutes } from './routes/real.js'
import { mcpRoutes } from './routes/mcp.js'
import { ordersRoutes } from './routes/orders.js'
import type { Pause } from './pause.js'
import type { Sponsor } from './sponsor.js'
import { LiveHub } from './ws.js'
import { StreamHub } from './stream.js'
import { streamRoutes } from './routes/stream.js'

export interface ApiConfig {
  /** How long the market list, token reads and the public launch reads are shared in this process, in ms (default 5 s / 3 s / 2 s); tests that change the data between reads set 0. */
  readCacheMs?: number
  /** The incident switch (QWOOP_PAUSE, docs/INCIDENT.md): methods that build nothing, and the sponsor. */
  pause?: Pause
  /** Origins allowed to call the API with cookies and to open the WebSocket. */
  origins: readonly string[]
  /** The domain users sign in to (in the sign-in note). */
  domain: string
  /** Genesis hash of the network, base64: a sign-in or a transaction for another network is refused. */
  genesisHash: string
  /**
   * Pact V2's ids, for Terminal trades of a token with no Tinyman pool (7 Dec). Left out: Pact on
   * mainnet only (from the genesis hash); null turns Pact off.
   */
  pact?: PactIds | null
  /**
   * Every QwoopFactory served, oldest first. The last one is the current factory: new launches go
   * there, and a request that names a launch without its factory means one of the current factory.
   * Old factories keep trading forever (the contracts are immutable), so they are never dropped.
   */
  factoryAppIds: readonly bigint[]
  /**
   * The version each factory runs, as the startup checks found it on chain (src/factories.ts):
   * each factory is called through its own ARC-56 and its launches are described by its rules.
   * A factory missing here is looked up on chain the first time it is needed (tests build the app
   * without the checks); main.ts always passes the map.
   */
  factoryVersions?: FactoryVersions
  buybackAppId: bigint
  /**
   * QwoopBuybackV2: /v1/burns shows the liquidity it locked in the $QWOOP pool (its share now, what
   * it added, what its harvests paid). Unset: no liquidity section.
   */
  buybackV2AppId?: bigint
  tinymanAppId: bigint
  /** The Terminal fee on the Tinyman swaps Qwoop builds, in bps (default 100 = 1%, at most 100). */
  terminalFeeBps?: number
  /**
   * Where the Terminal fee goes, less the referrers' shares: QwoopBuyback (default) or the treasury
   * QwoopBuyback pays, read from its state. The site accepts both (NEXT_PUBLIC_QWOOP_TREASURY_ADDRESS).
   */
  terminalFeeTo?: 'buyback' | 'treasury'
  /** $QWOOP: a wallet with at least HOLDER_MIN_TOKENS of it, the Qwoop Locker included, pays HOLDER_FEE_BPS; unset: no discount. */
  qwoopAssetId?: bigint
  /** QwoopRewards (the traders' cashback); unset: the rewards routes answer { enabled: false }. */
  rewardsAppId?: bigint
  /** QwoopRewardsV2, the second factory's cashback (summed with the first in the address view, claimed together). */
  rewardsV2AppId?: bigint
  /** QwoopLocker (token locks); unset: the locks routes answer { enabled: false } and the lock methods 404. */
  lockerAppId?: bigint
  /** The vote token's total supply, base units, read at start (governanceStartupCheck): 1% of it lets a wallet submit a proposal. */
  governanceSupply?: bigint
  /**
   * The locked amount (base units) a wallet outside the team needs to submit a proposal; unset: 1% of
   * governanceSupply (PROPOSAL_MIN_LOCKED_BPS). Only the testnet rehearsal sets it (main.ts refuses it on mainnet).
   */
  proposalMinLocked?: bigint
  /** The team's wallets (QWOOP_GOV_TEAM): their proposals open at once; everyone else's wait for review. */
  govTeam?: string[]
  /**
   * More of the team's own wallets (QWOOP_STATS_EXCLUDE), left out of the user counts of the stats
   * page's network section with QWOOP_GOV_TEAM, the treasury (read from QwoopBuyback) and the
   * profiles' team wallets: the team's trades are not users'.
   */
  statsExclude?: string[]
  /**
   * Set when the start found the vote token unsafe for voting (a clawback address: src/governance.ts,
   * governanceStartupCheck): the governance routes then answer { enabled: false } as if it were unset.
   */
  governanceOffReason?: string
  /** QwoopOrders (limit orders); unset: the orders routes answer { enabled: false } and the order methods 404. */
  ordersAppId?: bigint
  /** Session cookie flags: Secure everywhere but local tests. */
  secureCookies: boolean
  /** Cookie domain (".qwoop.fun"), or undefined for the API host only. */
  cookieDomain?: string
  /** A domain the session cookie used to be set on (".qwoop.fun"): cleared at sign-in and sign-out. */
  legacyCookieDomain?: string
  /** Salt for hashing IPs before they are stored (rate limits, sponsor caps); never logged. */
  ipSalt: string
  /** Global request ceiling per IP per minute (public reads). */
  rateLimitPerMinute?: number
  /**
   * How many proxies sit in front of the API (Railway: 1). The client IP is read that many hops from
   * the right of X-Forwarded-For; anything further left is written by the client and never trusted.
   */
  trustedProxyHops?: number
  /**
   * Behind Cloudflare: take the client IP from CF-Connecting-IP, but only on requests that carry one of
   * `originSecrets` in the x-qwoop-origin header (a Cloudflare transform rule adds it), so nobody
   * reaching the origin directly can choose their IP. Off: trustedProxyHops decides. Trusting alone
   * refuses nobody (requests without the secret are counted in the log), so the switch to the proxy
   * costs nothing while resolvers still hold the old DNS answer.
   */
  trustCloudflare?: boolean
  /**
   * The public commit this process was built from (Railway's RAILWAY_GIT_COMMIT_SHA, a commit of
   * github.com/qwoopfun/qwoop), shown in /v1/status so anyone can tie the running API to reviewed code.
   */
  releaseCommit?: string
  /** One secret, or two while it is rotated; each at least 32 characters (main.ts checks). */
  originSecrets?: string[]
  /**
   * SHA-256 (hex) of the keys the web's server rendering sends (x-qwoop-ssr-key) with the visitor's
   * address (x-qwoop-client-ip), so /v1/risk counts each visitor rather than Vercel's shared address.
   * Only the hash is kept here. Any other caller's x-qwoop-client-ip is ignored. Empty: every caller
   * counts by its own address.
   */
  riskSsrKeyHashes?: string[]
  /**
   * With trustCloudflare: refuse (403) every request without an origin secret, all but Railway's
   * healthcheck (HEALTHCHECK_PATH) and the Vestige hosts (vestigeHosts, DNS only), where only GET and
   * HEAD reach the Vestige routes (and OPTIONS, the CORS preflight). Turned on once no request comes
   * without the secret any more (the log says).
   */
  enforceOrigin?: boolean
  /**
   * A header the edge proxy overwrites with the client's IP (Railway documents x-real-ip), lowercase;
   * when set and valid it wins over X-Forwarded-For (QWOOP_CLIENT_IP_HEADER). Opt-in: only where
   * every request comes through that proxy.
   */
  clientIpHeader?: string
  /** Simulations the transaction builder runs at once, all requests together (default 8). */
  simulateConcurrency?: number
  /** NFD API origin for name lookups (https://api.nf.domains on mainnet); unset: no names. */
  nfdApi?: string
  /** IPFS gateways for token images and logos, tried in order (a dedicated one first); unset: DEFAULT_IPFS_GATEWAYS (Pinata, ipfs.io, dweb.link). */
  ipfsGateways?: string[]
  /**
   * The API's own public origin (https://api.qwoop.fun), for the absolute image links of the
   * Vestige-compatible API (routes/vestige.ts); unset: those links are null.
   */
  publicApiUrl?: string
  /**
   * Hosts that serve the Vestige-compatible API at their root (QWOOP_VESTIGE_HOSTS), as Vestige served
   * api.vestigelabs.org: a client that builds `new URL('/assets/price', base)` drops any path in its
   * base, so /vestige/v4 alone does not reach it. Every path on such a host is read under /vestige/v4.
   */
  vestigeHosts?: string[]
  /** Pinata JWT for the creator's image upload; unset: uploads are off, the creator pastes a link. */
  pinataJwt?: string
  /** Uploads by everyone in a day (default 50). */
  uploadsPerDayTotal?: number
  /** All uploads ever (Pinata's free plan holds 500 files). */
  uploadsTotal?: number
}

export interface ApiDeps {
  db: QwoopDb
  /**
   * The Vestige-compatible routes' own connections (a few, with a short statement timeout), so a
   * flood of public reads cannot take the Terminal's; unset: they share `db`.
   */
  publicDb?: QwoopDb
  algorand: AlgorandClient
  config: ApiConfig
  /** Pays the network fee of eligible groups; undefined: users pay their own fees. */
  sponsor?: Sponsor
  /** NFD names; built from config.nfdApi unless a test passes its own. */
  names?: NameService
  /** Token images; built from config unless a test passes its own. */
  images?: ImageService
  /** Whether an account holds enough ALGO to upload an image; read from algod unless a test passes its own. */
  funded?: (address: string) => Promise<boolean>
  /** The cashback reader, every rewards app; built from config.rewardsAppId / rewardsV2AppId unless a test passes its own. */
  rewards?: RewardsSet
  /** Live events; created here unless a test passes its own. */
  hub?: LiveHub
  /** The event stream for bots (GET /v1/stream); tests pass one with short timers. */
  stream?: StreamHub
  /** The chain facts behind /v1/stats (balances, the treasury); read from algod unless a test passes its own. */
  chainFacts?: typeof chainFacts
  /** SideShift, for /v1/fund (funding from other chains); undefined: the routes answer fund_off. */
  sideshift?: SideShift
  /** The ASA risk scanner behind /v1/risk/:assetId; undefined: that route answers 404 { enabled: false }. */
  risk?: RiskService
  logger?: boolean
  /** Where the log goes when logger is on (default stdout); for tests. */
  logStream?: { write(line: string): void }
}

export { toJson }

declare module 'fastify' {
  interface FastifyInstance {
    deps: ApiDeps
    hub: LiveHub
  }
  interface FastifyRequest {
    /** The client's IP as the config trusts it (ip.ts); use it, never req.ip. */
    clientIp: string
  }
}

/**
 * What a request log line carries: method and path, no IP, no query string, no headers (cookies,
 * the origin secret). IPs are only ever stored hashed (hashIp).
 */
export function requestLogFields(req: Pick<FastifyRequest, 'method' | 'url' | 'id'>): Record<string, unknown> {
  return { method: req.method, url: req.url.split('?')[0], reqId: req.id }
}

/**
 * The path Railway's healthcheck calls on the origin, without the origin secret: the process and one
 * database round trip, nothing else (a slow node or a full status build must not fail a deploy).
 */
export const HEALTHCHECK_PATH = '/v1/health'
/** Answered without the origin secret too: Railway's healthcheck, which calls the origin directly (a plain read, never an upgrade). */
const isHealthcheck = (req: Pick<FastifyRequest, 'method' | 'url' | 'headers'>) =>
  (req.method === 'GET' || req.method === 'HEAD') && req.headers.upgrade === undefined && (req.url.split('?')[0] ?? '') === HEALTHCHECK_PATH
/** The Host header's name, lowercase, without a port. */
const hostOf = (req: { headers: { host?: string | undefined } }) => String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '')
/** How often trust-only mode logs the requests that came without the origin secret. */
const UNSIGNED_LOG_MS = 60_000
/** At most this many host names counted one by one in that log; the rest go under "other". */
const UNSIGNED_HOSTS = 16

export async function buildApp(deps: ApiDeps): Promise<FastifyInstance> {
  const hops = deps.config.trustedProxyHops ?? 1
  // hop 0 is the socket peer (our proxy): trust exactly `hops` of them, never the client's own XFF entries
  const originSecrets = (deps.config.originSecrets ?? []).filter((x) => x !== '')
  const ipConfig = { trustCloudflare: deps.config.trustCloudflare === true && originSecrets.length > 0, originSecrets, ...(deps.config.clientIpHeader ? { clientIpHeader: deps.config.clientIpHeader } : {}) }
  const vestigeHosts = new Set((deps.config.vestigeHosts ?? []).map((h) => h.toLowerCase()))
  const isVestigeHost = (req: { headers: { host?: string | undefined } }) => vestigeHosts.size > 0 && vestigeHosts.has(hostOf(req))
  const app = Fastify({
    logger: deps.logger === true ? { serializers: { req: (req: FastifyRequest) => requestLogFields(req) }, ...(deps.logStream ? { stream: deps.logStream } : {}) } : false,
    trustProxy: (_addr: string, hop: number) => hop < hops,
    bodyLimit: 64 * 1024,
    // a Vestige host (vestigeHosts): every path is the Vestige-compatible API's, read under its prefix
    rewriteUrl: (req) => {
      const url = req.url ?? '/'
      if (!isVestigeHost(req) || url.startsWith('/vestige/v4/') || url === '/vestige/v4' || url.startsWith('/vestige/v4?')) return url
      // the host root, with or without a query, is the prefix itself (not "/vestige/v4/")
      return url === '/' || url.startsWith('/?') ? `/vestige/v4${url.slice(1)}` : `/vestige/v4${url}`
    },
  })
  app.decorateRequest('clientIp', '')
  if (deps.rewards === undefined) {
    const ids = [deps.config.rewardsAppId, deps.config.rewardsV2AppId].filter((a): a is bigint => a !== undefined)
    const sponsoredFrom = deps.sponsor?.limits.minClaimMicro ?? null
    if (ids.length > 0) deps.rewards = new RewardsSet(ids.map((id) => new RewardsService(deps.db, deps.algorand.client.algod, id, sponsoredFrom)), sponsoredFrom)
  }
  app.decorate('deps', deps)
  if (deps.config.factoryAppIds.length === 0) throw new Error('config.factoryAppIds is empty')
  const hub = deps.hub ?? new LiveHub(deps.db, deps.config.origins, undefined, currentFactory(deps.config.factoryAppIds), deps.config.factoryAppIds)
  app.decorate('hub', hub)

  app.setReplySerializer((payload) => toJson(payload))
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) })
    const status = (err as { statusCode?: number }).statusCode ?? 500
    // an error that names itself for the client (busy, ...) is expected, not a bug
    const named = (err as { publicError?: string }).publicError
    if (status >= 500 && named === undefined) req.log.error(err)
    return reply.code(status).send({ error: named ?? (status >= 500 ? 'internal_error' : (err as Error).message) })
  })

  // Registered before every other onRequest hook (this gate's, the rate limit's): its own hook marks
  // a real upgrade (req.ws), so it closes that socket itself when a plain answer (403, 429) ends it.
  await app.register(websocket, { options: { maxPayload: 4 * 1024 } })

  // Behind Cloudflare (enforceOrigin), the origin answers only what came through Cloudflare (it adds
  // the secret): a request straight to the Railway host would otherwise reach every route, past the
  // edge's limits and firewall. Railway's healthcheck (GET /v1/health) calls the origin directly, so it
  // stays open. So does a Vestige host: a fourth-level name (vestige.api.qwoop.fun) that Cloudflare's
  // free certificate does not cover, so it is DNS only; rewriteUrl keeps every path on it under
  // /vestige/v4, and here only GET and HEAD on those routes get through, plus CORS preflights, never
  // a WebSocket upgrade.
  // Trusting without enforcing refuses nobody: it counts what came without the secret, by host, for the log.
  const enforced = ipConfig.trustCloudflare && deps.config.enforceOrigin === true
  app.log.info({ originGate: enforced ? 'enforce' : ipConfig.trustCloudflare ? 'trust' : 'off', secrets: ipConfig.trustCloudflare ? originSecrets.length : 0, vestigeHosts: vestigeHosts.size }, 'origin gate')
  const unsigned = new Map<string, number>()
  const countUnsigned = (host: string) => {
    // a host name is at most 253 characters: anything longer is junk, kept out of the log line
    const h = host === '' ? '(none)' : host.length > 253 ? 'other' : host
    const key = unsigned.has(h) || unsigned.size < UNSIGNED_HOSTS ? h : 'other'
    unsigned.set(key, (unsigned.get(key) ?? 0) + 1)
  }
  const unsignedLog = ipConfig.trustCloudflare && !enforced
    ? setInterval(() => {
        if (unsigned.size === 0) return
        app.log.info({ byHost: Object.fromEntries(unsigned) }, 'requests without the Cloudflare origin secret (trust only: answered)')
        unsigned.clear()
      }, UNSIGNED_LOG_MS)
    : undefined
  unsignedLog?.unref()
  app.addHook('onClose', async () => clearInterval(unsignedLog))
  app.addHook('onRequest', async (req, reply) => {
    const vestige = isVestigeHost(req)
    // the Vestige host is DNS only: nothing on it comes through Cloudflare
    const signed = ipConfig.trustCloudflare && !vestige && hasOriginSecret(req.headers, originSecrets)
    if (ipConfig.trustCloudflare && !isHealthcheck(req)) {
      if (vestige) {
        if (enforced) {
          const route = req.routeOptions.url ?? ''
          const plain = req.headers.upgrade === undefined
          const read = (req.method === 'GET' || req.method === 'HEAD') && (route === '/vestige/v4' || route.startsWith('/vestige/v4/'))
          // the CORS plugin answers a preflight before routing: an OPTIONS without one has no route here
          const preflight = req.method === 'OPTIONS' && req.headers.origin !== undefined && req.headers['access-control-request-method'] !== undefined
          if (!plain || !(read || preflight)) return reply.code(403).send({ error: 'forbidden' })
        }
      } else if (!signed) {
        if (enforced) return reply.code(403).send({ error: 'forbidden' })
        countUnsigned(hostOf(req))
      }
    }
    req.clientIp = clientIp(req, signed ? ipConfig : { ...ipConfig, trustCloudflare: false })
  })

  await app.register(helmet, {
    // a JSON API (and images): no HTML, no scripts, no styles, so the strictest policy costs nothing.
    // useDefaults false: exactly these two directives, without helmet's defaults for HTML pages
    // (script-src 'self', style-src 'unsafe-inline', upgrade-insecure-requests, ...)
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    // nothing the API answers is ever shown in a frame, its own site's included
    frameguard: { action: 'deny' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
  app.addHook('onSend', async (req, reply) => {
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()')
    // an upgrade answered with a plain response (403, 429): the WebSocket plugin closes that socket next
    if ((req as { ws?: boolean }).ws === true) reply.header('connection', 'close')
  })
  // our site: every method, with its cookies. Any other site (the public API, /docs/api): GET only,
  // never with cookies, so a page elsewhere can read public data but cannot act as a signed-in user
  await app.register(cors, {
    delegator: (req, cb) => {
      const origin = req.headers.origin
      const ours = origin === undefined || deps.config.origins.includes(origin)
      // a preflight for a GET (a public client that sends a header, an API key) is a read too
      const read = req.method === 'GET' || req.method === 'HEAD' || (req.method === 'OPTIONS' && String(req.headers['access-control-request-method'] ?? '').toUpperCase() === 'GET')
      // the MCP server (routes/mcp.ts): any site may POST to it, never with cookies (it reads none)
      if (!ours && (req.url ?? '').split('?')[0] === '/mcp') return cb(null, { origin: '*', credentials: false, methods: ['POST'], allowedHeaders: ['content-type', 'accept', 'mcp-protocol-version'], maxAge: 600 })
      cb(null, ours ? { origin: true, credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'], maxAge: 600 } : { origin: read ? '*' : false, credentials: false, methods: ['GET'], allowedHeaders: ['content-type', 'x-api-key', 'accept', 'last-event-id'], maxAge: 600 })
    },
  })
  await app.register(cookie)
  // limits count an IPv6 client by its /64
  await app.register(rateLimit, { max: deps.config.rateLimitPerMinute ?? 300, timeWindow: '1 minute', keyGenerator: (req) => ipGroup(req.clientIp || clientIp(req, ipConfig)) })

  // Writes that ride on the session cookie must come from our own site (CSRF). Browsers send Origin
  // on every write; a write with the session cookie and no Origin did not come from our site's
  // pages, so it is refused too. A write without the cookie (a public client) may leave Origin out.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return
    // the MCP server never reads the session cookie (routes/mcp.ts forwards none): no CSRF to stop
    if (req.routeOptions.url === '/mcp') return
    const origin = req.headers.origin
    if (origin !== undefined && !deps.config.origins.includes(origin)) return reply.code(403).send({ error: 'origin_not_allowed' })
    if (origin === undefined && req.cookies?.[SESSION_COOKIE] !== undefined) return reply.code(403).send({ error: 'origin_required' })
  })

  await app.register(publicRoutes, { prefix: '/v1' })
  await app.register(authRoutes, { prefix: '/v1/auth' })
  await app.register(meRoutes, { prefix: '/v1/me' })
  await app.register(controlRoutes, { prefix: '/v1' })
  await app.register(realRoutes, { prefix: '/v1' })
  await app.register(callsRoutes, { prefix: '/v1' })
  await app.register(leaderboardRoutes, { prefix: '/v1' })
  await app.register(profileRoutes, { prefix: '/v1' })
  await app.register(profilesRoutes(deps.funded ?? ((who) => walletFunded(deps.algorand.client.algod, who))), { prefix: '/v1' })
  await app.register(statsRoutes, { prefix: '/v1' })
  await app.register(marketRoutes, { prefix: '/v1' })
  await app.register(burnsRoutes, { prefix: '/v1' })
  await app.register(supplyRoutes, { prefix: '/v1' })
  // Vestige's v4 read API, for the bots and apps that used it (Vestige closes on 31 Dec 2026)
  await app.register(vestigeRoutes, { prefix: '/vestige/v4' })
  await app.register(riskRoutes(deps.risk, deps.config.riskSsrKeyHashes), { prefix: '/v1' })
  await app.register(linksRoutes, { prefix: '/v1' })
  await app.register(scheduledRoutes, { prefix: '/v1' })
  await app.register(verifyRoutes, { prefix: '/v1' })
  await app.register(competitionRoutes, { prefix: '/v1' })
  await app.register(governanceRoutes, { prefix: '/v1' })
  await app.register(referralsRoutes, { prefix: '/v1' })
  await app.register(callsMeRoutes, { prefix: '/v1/me' })
  await app.register(txRoutes, { prefix: '/v1/tx' })
  await app.register(locksRoutes, { prefix: '/v1' })
  await app.register(ordersRoutes, { prefix: '/v1' })
  await app.register(fundRoutes(deps.sideshift), { prefix: '/v1' })
  await app.register(rewardsRoutes(deps.rewards), { prefix: '/v1' })
  await app.register(namesRoutes(deps.names ?? new NameService(deps.config.nfdApi)), { prefix: '/v1' })
  await app.register(
    imagesRoutes(deps.images ?? new ImageService(deps.db, { ...(deps.config.ipfsGateways ? { gateways: deps.config.ipfsGateways } : {}), ...(deps.config.pinataJwt ? { pinataJwt: deps.config.pinataJwt } : {}) }), deps.config.uploadsPerDayTotal, deps.config.uploadsTotal, deps.funded ?? ((who) => walletFunded(deps.algorand.client.algod, who))),
    { prefix: '/v1' },
  )
  await app.register(mcpRoutes({ risk: deps.risk !== undefined }))
  const stream = deps.stream ?? new StreamHub(deps.db)
  await app.register(streamRoutes(stream), { prefix: '/v1' })
  // before the server closes: an open stream would keep it waiting, so each is told when to come back
  app.addHook('preClose', async () => stream.stop())
  app.register(async (scope) => {
    scope.get('/v1/ws', { websocket: true }, (socket, req) => hub.connect(socket, ipGroup(req.clientIp), req.headers.origin))
  })
  app.addHook('onClose', async () => hub.stop())
  return app
}
