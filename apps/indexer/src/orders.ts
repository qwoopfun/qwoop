import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import ordersSpec from '@qwoop/contracts/artifacts/qwoop_orders/QwoopOrders.arc56.json' with { type: 'json' }
import type { QwoopDb } from '@qwoop/db'
import { type AppReader, decodeTinymanPoolState, isNotFound, latestBlockTime, poolProgram, tinymanSwapOut } from '@qwoop/market'
import algosdk from 'algosdk'
import { type Alert, type AlertSink, consoleAlert } from './alert.js'
import { isTransient, type KeeperSigner } from './keeper.js'
import { ALARM_POOLS, recentAlerts } from './poolwatch.js'
import { appProblem } from './startup.js'

/** The app this keeper speaks to (QwoopOrders.version()). */
export const ORDERS_VERSION = 'qwoop-orders/2'
/** The contract's fee on a fill, in basis points (contract.algo.ts FEE_BPS). */
export const ORDERS_FEE_BPS = 100n
const BPS = 10_000n
export const SIDE_BUY = 0n
export const SIDE_SELL = 1n
/** A pool alert keeps buys out of that pool this long (the API's ALERT_SHOWN_MS). */
export const ORDERS_ALERT_HOLD_MS = 7 * 86_400_000
/** An order whose send fails for an unexpected reason this many times in a row is reported (once per window). */
export const ORDER_MAX_FAILURES = 5
/** After an unexpected failure or a few refusals in a row an order rests this long, doubled each time, up to ORDER_REST_MAX_MS. */
export const ORDER_REST_MS = 60_000
export const ORDER_REST_MAX_MS = 6 * 3_600_000
/**
 * An order whose send failed for a reason that does not change by itself (an account that must opt
 * in, a frozen holding, a payment below an account's minimum balance) rests this long.
 */
export const ORDER_STUCK_REST_MS = 2 * 3_600_000
/** Race refusals in a row before an order starts resting (the pool may keep moving under it). */
export const ORDER_MAX_REFUSALS = 3
/** A holding read from algod (opted in, frozen) is reused this long... */
export const HOLDING_TTL_MS = 5 * 60_000
/** ...and one that blocks the order (not opted in, frozen) this long: only its owner can change it, and it costs them nothing to wait. */
export const BLOCKED_HOLDING_TTL_MS = 15 * 60_000
/** The same alert reason is raised at most once in this window; the next one says how many were held back. */
export const ORDERS_ALERT_WINDOW_MS = 60 * 60_000
/** Order boxes read at once (the rest of a tick's reads wait their turn), and pools read at once. */
export const READ_PARALLEL = 4
/** Under this balance the keeper raises orders_treasury_low: an empty treasury refuses every fee under 0.1 ALGO. */
export const ORDERS_TREASURY_LOW = 200_000n
/** An account's minimum balance with nothing in it: a payment that leaves a closed account under it fails. */
const ACCOUNT_MIN_BALANCE = 100_000n

/** The contract's 1% (rounded down), as contract.algo.ts feeOf. */
export function feeOf(amount: bigint): bigint {
  return (amount * ORDERS_FEE_BPS) / BPS
}

/** The least the pool must pay on a sell so that the seller still gets minOut after the 1% (contract.algo.ts sellPoolMin). */
export function sellPoolMin(minOut: bigint): bigint {
  const keep = BPS - ORDERS_FEE_BPS
  return (minOut * BPS + keep - 1n) / keep
}

export interface Order {
  readonly id: bigint
  readonly owner: string
  readonly side: bigint
  readonly asset: bigint
  readonly amountIn: bigint
  readonly minOut: bigint
  readonly expiresAt: bigint
  readonly createdAt: bigint
}

/** An order box: name 'o' + uint64 id, value the ARC-4 OrderRecord (address, then six uint64). */
export function decodeOrder(name: Uint8Array, value: Uint8Array): Order | null {
  if (name.length !== 9 || name[0] !== 0x6f || value.length !== 80) return null
  const n = new DataView(name.buffer, name.byteOffset, name.byteLength)
  const v = new DataView(value.buffer, value.byteOffset, value.byteLength)
  const u = (i: number) => v.getBigUint64(32 + 8 * i)
  return {
    id: n.getBigUint64(1),
    owner: algosdk.encodeAddress(value.slice(0, 32)),
    side: u(0),
    asset: u(1),
    amountIn: u(2),
    minOut: u(3),
    expiresAt: u(4),
    createdAt: u(5),
  }
}

export interface PoolQuote {
  /** asset_1_reserves: the token. */
  readonly reserveAsset: bigint
  /** asset_2_reserves: ALGO. */
  readonly reserveAlgo: bigint
  /** total_fee_share, in basis points of the input. */
  readonly feeBps: bigint
}

/**
 * Tinyman v2 fixed-input output, with its fee on the input rounded up: never more than the pool
 * pays, so an order this calls fillable is fillable unless the pool moves before the fill lands.
 */
export const quoteOut = (p: PoolQuote, side: 'buy' | 'sell', amountIn: bigint): bigint => tinymanSwapOut(p, side === 'buy', amountIn, p.feeBps)

export type Verdict =
  | { readonly act: 'expire' }
  | { readonly act: 'fill'; readonly quote: bigint }
  | { readonly act: 'wait'; readonly why: 'price' | 'paused' | 'no pool' }

/**
 * What to do with one order now. `now` is the latest block's timestamp (what the contract reads).
 * A buy into a pool the reserve watch flagged waits; a sell never does: its minOut protects it and
 * holding a seller in a pool under attack only hurts them.
 */
export function judgeOrder(o: Order, now: bigint, pool: PoolQuote | null, paused: boolean): Verdict {
  if (now >= o.expiresAt) return { act: 'expire' }
  if (pool === null) return { act: 'wait', why: 'no pool' }
  if (o.side === SIDE_BUY) {
    if (paused) return { act: 'wait', why: 'paused' }
    const quote = quoteOut(pool, 'buy', o.amountIn - feeOf(o.amountIn))
    return quote >= o.minOut ? { act: 'fill', quote } : { act: 'wait', why: 'price' }
  }
  const quote = quoteOut(pool, 'sell', o.amountIn)
  return quote >= sellPoolMin(o.minOut) ? { act: 'fill', quote } : { act: 'wait', why: 'price' }
}

export interface Paused {
  /** A Tinyman-wide alarm (ALARM_POOLS alerts in the last hour): no buy fills anywhere. */
  readonly alarm: boolean
  /** Pool addresses with an alert in the last ORDERS_ALERT_HOLD_MS. */
  readonly pools: ReadonlySet<string>
}

/** The reserve watch's verdict, read from qwoop.market_pool_watch (two small queries). */
export async function pausedFromDb(db: QwoopDb, now = new Date()): Promise<Paused> {
  const rows = await db
    .selectFrom('market_pool_watch')
    .select('pool')
    .where('alert_at', '>=', new Date(now.getTime() - ORDERS_ALERT_HOLD_MS))
    .execute()
  return { alarm: (await recentAlerts(db, now)) >= ALARM_POOLS, pools: new Set(rows.map((r) => r.pool)) }
}


export interface OrdersKeeperOptions {
  algorand: AlgorandClient
  ordersAppId: bigint
  tinymanAppId: bigint
  /** The keeper's hot account (QWOOP_KEEPER_MNEMONIC): it fronts the fees and gets the order's deposit back. */
  signer: KeeperSigner
  /** Which buys to hold back (default: none; main.ts reads the reserve watch). */
  paused?: () => Promise<Paused>
  /** At most this many fills and expiries that go through in one tick (default 10). */
  maxSendsPerTick?: number
  /**
   * At most this many sends on one token's orders (its pool) that do not go through (refused, failed,
   * network) in one tick (default 3); that token's other orders then wait for the next tick, and the
   * other tokens go on. Counted apart from the sends that go through, so orders that keep failing
   * cannot use up the good orders' budget.
   */
  maxFailuresPerPool?: number
  /** All tokens together: at most this many sends that do not go through in one tick (default 12), so the keeper never hammers algod. */
  maxFailuresPerTick?: number
  /** At most this many holding and balance reads in one tick (default 25); an order whose check would need more waits for the next tick. */
  maxLookupsPerTick?: number
  /** At most this many pools read in one tick (default 40), READ_PARALLEL at a time; the next tick goes on from where this one stopped. */
  maxPoolsPerTick?: number
  /** At most this many new order boxes read in one tick (default 200), READ_PARALLEL at a time; the rest the next ticks. */
  maxBoxReadsPerTick?: number
  /** Below this treasury balance the keeper raises orders_treasury_low (default ORDERS_TREASURY_LOW, 0.2 ALGO). */
  treasuryLow?: bigint
  /** The app's solvency (its free ALGO against the orders' funds) and the treasury's balance are read at most this often (default 5 min). */
  healthEveryMs?: number
  /** The same alert reason at most once in this window (default ORDERS_ALERT_WINDOW_MS, 1 h). */
  alertWindowMs?: number
  alert?: AlertSink
  now?: () => number
}

export interface OrderOutcome {
  readonly id: bigint
  readonly act: 'fill' | 'expire'
  readonly state: 'done' | 'refused' | 'network' | 'failed' | 'skipped'
  readonly txid?: string
  readonly note?: string
}

/**
 * What one tick spent: algod reads for the checks (holdings, the treasury), sends that went through,
 * sends that did not, orders left for the next tick (a check this tick had no budget or no answer
 * for), and the pool and order-box reads.
 */
export interface OrdersTickStats {
  lookups: number
  sends: number
  failures: number
  deferred: number
  poolReads: number
  boxReads: number
}

/** Contract refusals that only mean someone was faster or the pool moved: no alert, the order is read again next tick. */
const RACE = ['unknown order', 'order expired', 'below the limit', 'not expired']

/** Send errors that do not go away by themselves: the order rests ORDER_STUCK_REST_MS. */
const STUCK: readonly { readonly match: string; readonly reason: string }[] = [
  { match: 'must optin', reason: 'an account must opt in to the asset' },
  { match: 'frozen', reason: 'a holding of the asset is frozen' },
  { match: 'below min', reason: 'a payment would leave an account below its minimum balance' },
]

/** Skip notes (OrderOutcome.note) of the checks made before a send. */
export const SKIP = {
  notOptedIn: 'owner not opted in to the asset',
  ownerFrozen: 'owner holding frozen',
  appFrozen: "the app's holding of the asset is frozen",
  treasuryEmpty: 'treasury empty: a fee under 0.1 ALGO cannot be paid to it',
} as const

/** While the treasury is known to be empty it is read again at most this often (one read, only when a small fill waits for it). */
const TREASURY_RECHECK_MS = 10_000

interface Holding {
  readonly at: number
  readonly optedIn: boolean
  readonly frozen: boolean
}

interface Candidate {
  readonly order: Order
  readonly act: 'fill' | 'expire'
  /** The keeper's quote for a fill (pool output), 0 for an expiry. */
  readonly quote: bigint
}

interface PoolRead {
  readonly addr: string
  /** null: no live pool (algod answered 404, or the pool is empty). */
  readonly quote: PoolQuote | null
}

const backoff = (n: number) => Math.min(ORDER_REST_MS * 2 ** Math.max(0, n - 1), ORDER_REST_MAX_MS)

/** Runs `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: readonly T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/**
 * What is wrong with QWOOP_ORDERS_APP_ID, in words; null when the app runs this build's QwoopOrders
 * code. The keeper's first tick only asks the app its version, which any app can answer: a wrong id
 * would have the keeper pay fees to fill a lookalike's "orders". The API checks the same at its start.
 */
export const ordersProblem = (algod: AppReader, appId: bigint): Promise<string | null> =>
  appProblem(algod, appId, ordersSpec.byteCode.approval, `orders app ${appId} (QWOOP_ORDERS_APP_ID)`, 'QwoopOrders')

/**
 * The limit-order keeper: each tick it lists the QwoopOrders boxes, reads the pools of the orders
 * it holds, fills those the pool now pays at their limit or better, and expires those past their
 * date (each pays the caller its 0.01 ALGO deposit, which covers the fees). It reads the chain and
 * decides; the contract checks everything again, and the composer simulates every call first, so a
 * fill that is no longer possible costs nothing. Anyone may fill or expire: this is the bot that
 * makes sure someone does. It runs in the indexer's process, behind the same leader lock as the
 * launchpad keeper.
 *
 * Cheap orders must never stall the good ones (security review 16 Dec, findings 3 and 9; Gemini 4
 * Neon's review the same day, review notes of 16 Dec):
 *  - fills go first, expiries after (an expiry only returns funds the owner can also take back);
 *    within each, orders never seen blocked or failing go first, so stuck ones cannot spend the
 *    holding reads before a new order gets its own;
 *  - before a send, the conditions that make the call fail for sure are checked (the owner not
 *    opted in to the asset or frozen in it, the app's own holding frozen, an empty treasury that a
 *    small fee cannot open) and such orders are skipped without sending. The holdings read for this
 *    are kept a few minutes, and only so many are read per tick;
 *  - only a 404 from algod means "not opted in" or "no pool"; any other failure of a read is an
 *    error: nothing is cached from it, the order waits for the next tick, and an alert goes out;
 *  - sends that do not go through have a small budget per token (pool) per tick, so one token's
 *    failing orders never hold back another's, and the order then rests: hours when the reason does
 *    not change by itself, a growing pause otherwise;
 *  - after a fill, the pool is read again before the next fill on it is judged;
 *  - order boxes and pools are read a few at a time, and only so many per tick;
 *  - an alert is raised once per reason per window, never once per order per tick.
 * It also watches the app's solvency (its free ALGO never under the orders' funds) and the treasury
 * (finding 6). qwoop-orders/2 keeps no opt-in reserve, so there is none to watch.
 */
export class OrdersKeeper {
  private readonly app: AppClient
  private readonly appAddress: string
  private readonly alert: AlertSink
  private readonly now: () => number
  /** Decoded orders by box name (base64); a box name is never reused for another order. */
  private readonly known = new Map<string, Order>()
  /** Sends in a row that did not go through, per order id, and when the order may be tried again. */
  private readonly failures = new Map<bigint, { n: number; restUntil: number }>()
  /** Orders last skipped by a check (owner not opted in, frozen...): they queue behind the others. */
  private readonly blocked = new Set<bigint>()
  /** Where the next tick's pool reads start, when there are more pools than one tick reads. */
  private poolTurn = 0
  /** (address:asset) holdings read from algod. */
  private readonly holdings = new Map<string, Holding>()
  /** Per alert reason: when it was last raised and how many were held back since. */
  private readonly alerted = new Map<string, { at: number; held: number }>()
  private treasury: { addr: string; balance: bigint; at: number } | undefined
  private healthAt: number | undefined
  private checked = false
  private halted = false
  private stats: OrdersTickStats = { lookups: 0, sends: 0, failures: 0, deferred: 0, poolReads: 0, boxReads: 0 }

  constructor(private readonly o: OrdersKeeperOptions) {
    o.algorand.setSigner(o.signer, o.signer.signer)
    this.app = o.algorand.client.getAppClientById({ appSpec: JSON.stringify(ordersSpec), appId: o.ordersAppId, defaultSender: o.signer })
    this.appAddress = algosdk.getApplicationAddress(o.ordersAppId).toString()
    this.alert = o.alert ?? consoleAlert
    this.now = o.now ?? Date.now
  }

  /** The open orders as last read, less those this keeper closed since (for logs and tests). */
  get open(): Order[] {
    return [...this.known.values()]
  }

  /** What the last tick spent (for logs and tests). */
  get lastTick(): Readonly<OrdersTickStats> {
    return { ...this.stats }
  }

  async tick(): Promise<OrderOutcome[]> {
    const algod = this.o.algorand.client.algod
    this.stats = { lookups: 0, sends: 0, failures: 0, deferred: 0, poolReads: 0, boxReads: 0 }
    this.halted = false
    if (!this.checked) {
      const v = (await this.app.send.call({ method: 'version', args: [] })).return as unknown as string
      if (v !== ORDERS_VERSION) throw new Error(`app ${this.o.ordersAppId} runs ${v}, this keeper speaks ${ORDERS_VERSION}`)
      this.checked = true
    }
    await this.health()
    const orders = await this.readOrders()
    if (orders.length === 0) return []
    this.sweep()

    const now = await latestBlockTime(algod)
    const paused = this.o.paused ? await this.o.paused() : { alarm: false, pools: new Set<string>() }
    const waiting = orders.filter((o) => {
      const f = this.failures.get(o.id)
      return f === undefined || f.restUntil <= this.now()
    })
    // the pools of the orders still live, a few at a time; an order whose pool was not read waits
    const pools = await this.readPools([...new Set(waiting.filter((o) => now < o.expiresAt).map((o) => o.asset))])
    const pausedPool = (p: PoolRead) => paused.alarm || paused.pools.has(p.addr)

    const fills: Candidate[] = []
    const expiries: Candidate[] = []
    for (const order of waiting) {
      if (now >= order.expiresAt) {
        expiries.push({ order, act: 'expire', quote: 0n })
        continue
      }
      const pool = pools.get(order.asset)
      if (pool === undefined) {
        this.stats.deferred++
        continue
      }
      const v = judgeOrder(order, now, pool.quote, pausedPool(pool))
      if (v.act === 'fill') fills.push({ order, act: 'fill', quote: v.quote })
    }
    // orders never seen blocked or failing first, then those a check skipped, then those that failed;
    // oldest first within each: an order placed earlier is served first when two want the same pool
    const rank = (c: Candidate) => (this.failures.has(c.order.id) ? 2 : this.blocked.has(c.order.id) ? 1 : 0)
    const turn = (a: Candidate, b: Candidate) => rank(a) - rank(b) || (a.order.id < b.order.id ? -1 : a.order.id > b.order.id ? 1 : 0)

    const out: OrderOutcome[] = []
    const maxSends = this.o.maxSendsPerTick ?? 10
    const maxFailures = this.o.maxFailuresPerTick ?? 12
    const maxPoolFailures = this.o.maxFailuresPerPool ?? 3
    /** Sends that did not go through this tick, per token. */
    const poolFailures = new Map<bigint, number>()
    /** Tokens whose pool a fill moved this tick: read again before the next fill on them. */
    const moved = new Set<bigint>()
    // fills first: a fill is what a user waits for; an expiry returns funds the owner can also take back by cancelling
    for (let c of [...fills.sort(turn), ...expiries.sort(turn)]) {
      if (this.halted || this.stats.sends >= maxSends || this.stats.failures >= maxFailures) break
      const asset = c.order.asset
      if ((poolFailures.get(asset) ?? 0) >= maxPoolFailures) continue
      if (c.act === 'fill' && moved.has(asset)) {
        const fresh = (await this.readPools([asset], true)).get(asset)
        if (fresh === undefined) continue
        pools.set(asset, fresh)
        moved.delete(asset)
        const v = judgeOrder(c.order, now, fresh.quote, pausedPool(fresh))
        if (v.act !== 'fill') continue
        c = { ...c, quote: v.quote }
      }
      const blocked = await this.blocker(c)
      if (blocked === 'defer') {
        this.stats.deferred++
        continue
      }
      if (blocked !== null) {
        this.blocked.add(c.order.id)
        out.push({ id: c.order.id, act: c.act, state: 'skipped', note: blocked })
        continue
      }
      this.blocked.delete(c.order.id)
      const r = await this.send(c.order, c.act)
      out.push(r)
      if (r.state === 'done') {
        this.stats.sends++
        if (c.act === 'fill') moved.add(asset)
      } else {
        this.stats.failures++
        poolFailures.set(asset, (poolFailures.get(asset) ?? 0) + 1)
      }
    }
    return out
  }

  /**
   * The pools of these tokens, READ_PARALLEL at a time and at most maxPoolsPerTick of them (taken in
   * turn across ticks when there are more). A token missing from the answer was not read: over the
   * cap, or algod failed (not a 404), which is raised as an alert and never taken for "no pool".
   */
  private async readPools(assets: readonly bigint[], again = false): Promise<Map<bigint, PoolRead>> {
    const out = new Map<bigint, PoolRead>()
    if (assets.length === 0) return out
    const sorted = [...assets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const cap = again ? sorted.length : Math.min(sorted.length, this.o.maxPoolsPerTick ?? 40)
    const start = cap < sorted.length ? this.poolTurn % sorted.length : 0
    const pick = Array.from({ length: cap }, (_, k) => sorted[(start + k) % sorted.length]!)
    if (cap < sorted.length) this.poolTurn = (start + cap) % sorted.length
    await eachLimited(pick, READ_PARALLEL, async (asset) => {
      const addr = new algosdk.LogicSigAccount(poolProgram(this.o.tinymanAppId, asset)).address().toString()
      this.stats.poolReads++
      const quote = await this.readPool(addr, asset)
      if (quote !== undefined) out.set(asset, { addr, quote })
    })
    return out
  }

  /**
   * Why sending this order now would fail for sure, or null when it may go through, or 'defer' when
   * the check needs a read this tick has no budget left for.
   */
  private async blocker(c: Candidate): Promise<string | null | 'defer'> {
    const { order } = c
    if (c.act === 'expire') {
      // an expired buy pays back ALGO only, at least 1 ALGO: that opens any account
      if (order.side === SIDE_BUY) return null
      const h = await this.holding(order.owner, order.asset)
      if (h === null) return 'defer'
      if (!h.optedIn) return SKIP.notOptedIn
      if (h.frozen) return SKIP.ownerFrozen
      return null
    }
    if (order.side === SIDE_BUY) {
      const h = await this.holding(order.owner, order.asset)
      if (h === null) return 'defer'
      if (!h.optedIn) return SKIP.notOptedIn
      if (h.frozen) return SKIP.ownerFrozen
      // the tokens come to the app first: a frozen holding of its own refuses them
      const mine = await this.holding(this.appAddress, order.asset)
      if (mine === null) return 'defer'
      if (mine.frozen || !mine.optedIn) {
        this.raise('app_frozen', {
          kind: 'order_blocked',
          message: `orders ${this.o.ordersAppId}: the app's holding of asset ${order.asset} is frozen (or gone): its buys cannot fill until the asset's freeze address unfreezes it; the owners can cancel`,
          ordersAppId: this.o.ordersAppId,
          asset: order.asset,
          orderId: order.id,
        })
        return SKIP.appFrozen
      }
    }
    // the 1% goes to the treasury in its own payment: under 0.1 ALGO it cannot open an empty account
    const fee = order.side === SIDE_BUY ? feeOf(order.amountIn) : feeOf(c.quote)
    if (fee > 0n && fee < ACCOUNT_MIN_BALANCE) {
      const empty = await this.treasuryEmpty()
      if (empty === null) return 'defer'
      if (empty) return SKIP.treasuryEmpty
    }
    return null
  }

  /** A holding as read at most HOLDING_TTL_MS ago (BLOCKED_HOLDING_TTL_MS when it blocks), or null when this tick may read no more. */
  private async holding(addr: string, asset: bigint): Promise<Holding | null> {
    const key = `${addr}:${asset}`
    const t = this.now()
    const h = this.holdings.get(key)
    if (h !== undefined && t - h.at < (h.optedIn && !h.frozen ? HOLDING_TTL_MS : BLOCKED_HOLDING_TTL_MS)) return h
    if (this.stats.lookups >= (this.o.maxLookupsPerTick ?? 25)) return null
    this.stats.lookups++
    let r: Awaited<ReturnType<ReturnType<algosdk.Algodv2['accountAssetInformation']>['do']>> | null
    try {
      r = await this.o.algorand.client.algod.accountAssetInformation(addr, Number(asset)).do()
    } catch (e) {
      // only a 404 says "not opted in"; anything else is no answer: nothing cached, the order waits
      if (!isNotFound(e)) {
        this.readFailed(`holding ${addr} of asset ${asset}`, e)
        return null
      }
      r = null
    }
    const fresh: Holding = { at: t, optedIn: r?.assetHolding !== undefined, frozen: r?.assetHolding?.isFrozen === true }
    this.holdings.set(key, fresh)
    return fresh
  }

  /** An algod read that failed for another reason than 404: one alert per window (transient blips included: they are not "not found" either). */
  private readFailed(what: string, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e)
    this.raise('read_failed', {
      kind: 'orders_read_failed',
      message: `orders ${this.o.ordersAppId}: algod failed to read the ${what}${isTransient(e) ? ' (a network error)' : ''}: ${msg.slice(0, 200)}; the orders it concerns wait, nothing is taken for "not opted in" or "no pool"`,
      ordersAppId: this.o.ordersAppId,
      transient: isTransient(e),
      error: msg.slice(0, 500),
    })
  }

  /**
   * True when the treasury holds nothing (so a fee under 0.1 ALGO fails), false when it holds something
   * or is not known yet, null when it must be read again and this tick may read no more, or algod did
   * not answer (the order waits; one failed read never ends the whole tick).
   */
  private async treasuryEmpty(): Promise<boolean | null> {
    const tr = this.treasury
    if (tr === undefined || tr.balance > 0n) return false
    if (this.now() - tr.at >= TREASURY_RECHECK_MS) {
      if (this.stats.lookups >= (this.o.maxLookupsPerTick ?? 25)) return null
      this.stats.lookups++
      try {
        tr.balance = BigInt((await this.o.algorand.client.algod.accountInformation(tr.addr).exclude('all').do()).amount)
      } catch (e) {
        this.readFailed(`treasury ${tr.addr}`, e)
        return null
      }
      tr.at = this.now()
    }
    return tr.balance === 0n
  }

  /** Forgets holdings past their time, so the cache stays the size of the open orders. */
  private sweep(): void {
    const t = this.now()
    for (const [k, h] of this.holdings) if (t - h.at >= BLOCKED_HOLDING_TTL_MS) this.holdings.delete(k)
  }

  /**
   * At most once every healthEveryMs: the app's solvency (its ALGO above its minimum balance must
   * cover the orders' funds, escrowedAlgo; only a change in the network's minimum balances could
   * break that) and the treasury's balance, each with its alert. Never stops the tick.
   */
  private async health(): Promise<void> {
    const t = this.now()
    if (this.healthAt !== undefined && t - this.healthAt < (this.o.healthEveryMs ?? 300_000)) return
    this.healthAt = t
    const algod = this.o.algorand.client.algod
    try {
      const app = await algod.getApplicationByID(Number(this.o.ordersAppId)).do()
      let escrowed = 0n
      let treasury: string | undefined
      for (const kv of app.params?.globalState ?? []) {
        const k = Buffer.from(kv.key).toString('latin1')
        if (k === 'e') escrowed = BigInt(kv.value.uint)
        if (k === 'tr' && kv.value.bytes.length === 32) treasury = algosdk.encodeAddress(kv.value.bytes)
      }
      const acct = await algod.accountInformation(this.appAddress).exclude('all').do()
      const free = BigInt(acct.amount) - BigInt(acct.minBalance)
      if (free < escrowed) {
        this.raise('underfunded', {
          kind: 'orders_underfunded',
          message: `orders ${this.o.ordersAppId} holds ${Number(free) / 1e6} ALGO above its minimum balance for ${Number(escrowed) / 1e6} ALGO owed to open orders: the last refunds or fills could fail (did the network raise a minimum balance?); the contract cannot be changed, a new version would be needed`,
          ordersAppId: this.o.ordersAppId,
          free,
          escrowed,
        })
      }
      if (treasury !== undefined) {
        const balance = BigInt((await algod.accountInformation(treasury).exclude('all').do()).amount)
        this.treasury = { addr: treasury, balance, at: t }
        const low = this.o.treasuryLow ?? ORDERS_TREASURY_LOW
        if (balance < low) {
          this.raise('treasury_low', {
            kind: 'orders_treasury_low',
            message: `the treasury ${treasury} of orders ${this.o.ordersAppId} holds ${Number(balance) / 1e6} ALGO (below ${Number(low) / 1e6})${balance === 0n ? ': every fill whose 1% fee is under 0.1 ALGO (orders under 10 ALGO) fails until it holds 0.1 ALGO' : ''}; never close that account`,
            ordersAppId: this.o.ordersAppId,
            treasury,
            balance,
            threshold: low,
          })
        }
      }
    } catch (e) {
      console.error('orders health read failed:', (e as Error).message)
    }
  }

  /** Raises an alert at most once per reason per window; the next one says how many were held back. */
  private raise(reason: string, a: Alert): void {
    const t = this.now()
    const last = this.alerted.get(reason)
    if (last !== undefined && t - last.at < (this.o.alertWindowMs ?? ORDERS_ALERT_WINDOW_MS)) {
      last.held++
      return
    }
    const held = last?.held ?? 0
    this.alerted.set(reason, { at: t, held: 0 })
    this.alert(held > 0 ? { ...a, message: `${a.message} (${held} more since the last alert)`, heldBack: held } : a)
  }

  /**
   * The open orders: one box list per tick, and only boxes not seen before are read, READ_PARALLEL at
   * a time and at most maxBoxReadsPerTick (the rest the next ticks). A box gone between the list and
   * its read (404: the order closed) is left out; any other failure leaves it for the next tick.
   */
  private async readOrders(): Promise<Order[]> {
    const algod = this.o.algorand.client.algod
    const appId = Number(this.o.ordersAppId)
    const { boxes } = await algod.getApplicationBoxes(appId).do()
    const live = new Set<string>()
    const fresh: { key: string; name: Uint8Array }[] = []
    for (const b of boxes) {
      const key = Buffer.from(b.name).toString('base64')
      live.add(key)
      if (!this.known.has(key)) fresh.push({ key, name: b.name })
    }
    await eachLimited(fresh.slice(0, this.o.maxBoxReadsPerTick ?? 200), READ_PARALLEL, async ({ key, name }) => {
      this.stats.boxReads++
      try {
        const box = await algod.getApplicationBoxByName(appId, name).do()
        const order = decodeOrder(name, box.value)
        if (order !== null) this.known.set(key, order)
      } catch (e) {
        if (!isNotFound(e)) this.readFailed(`order box ${key}`, e)
      }
    })
    for (const key of this.known.keys()) {
      if (!live.has(key)) {
        const id = this.known.get(key)!.id
        this.failures.delete(id)
        this.blocked.delete(id)
        this.known.delete(key)
      }
    }
    return [...this.known.values()]
  }

  /**
   * A pool's reserves; null when it has none (algod answered 404: the account never opted in to
   * Tinyman, or its state is empty); undefined when algod failed otherwise (an alert, no answer).
   */
  private async readPool(addr: string, asset: bigint): Promise<PoolQuote | null | undefined> {
    let info: Awaited<ReturnType<ReturnType<algosdk.Algodv2['accountApplicationInformation']>['do']>> | null
    try {
      info = await this.o.algorand.client.algod.accountApplicationInformation(addr, Number(this.o.tinymanAppId)).do()
    } catch (e) {
      if (!isNotFound(e)) {
        this.readFailed(`Tinyman pool ${addr} of asset ${asset}`, e)
        return undefined
      }
      info = null
    }
    const kv = info?.appLocalState?.keyValue
    if (!kv) return null
    const { reserveAsset, reserveAlgo, feeBps } = decodeTinymanPoolState(kv)
    if (reserveAsset === undefined || reserveAlgo === undefined || feeBps === undefined || reserveAsset === 0n || reserveAlgo === 0n) return null
    return { reserveAsset, reserveAlgo, feeBps }
  }

  private async send(order: Order, act: 'fill' | 'expire'): Promise<OrderOutcome> {
    try {
      const r = await this.o.algorand
        .newGroup()
        .addAppCallMethodCall(await this.app.params.call({ method: act, args: [order.id], maxFee: microAlgo(20_000) }))
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true })
      this.failures.delete(order.id)
      // the box is gone: forget it now, not at the next list
      for (const [key, o] of this.known) if (o.id === order.id) this.known.delete(key)
      this.blocked.delete(order.id)
      return { id: order.id, act, state: 'done', txid: r.txIds.at(-1)! }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (isTransient(e)) return { id: order.id, act, state: 'network', note: msg.slice(0, 300) }
      const t = this.now()
      const keeper = this.o.signer.toString()
      // the keeper itself cannot pay the fees: no order is at fault, and no other send would go through
      if ((msg.includes('overspend') || msg.includes('below min')) && msg.includes(keeper)) {
        this.halted = true
        this.raise('keeper_funds', { kind: 'keeper_low_balance', message: `orders keeper ${keeper} cannot pay the fees of a ${act}: top it up`, keeper, ordersAppId: this.o.ordersAppId, error: msg.slice(0, 500) })
        return { id: order.id, act, state: 'failed', note: 'the keeper cannot pay the fees' }
      }
      // the treasury was emptied since it was last read: small fills are skipped until it holds 0.1 ALGO again
      const tr = this.treasury
      if (tr !== undefined && msg.includes('below min') && msg.includes(tr.addr)) {
        tr.balance = 0n
        tr.at = t
        return { id: order.id, act, state: 'failed', note: SKIP.treasuryEmpty }
      }
      const f = this.failures.get(order.id) ?? { n: 0, restUntil: 0 }
      f.n++
      this.failures.set(order.id, f)
      const stuck = STUCK.find((s) => msg.includes(s.match))
      if (stuck !== undefined) {
        this.holdings.delete(`${order.owner}:${order.asset}`)
        this.holdings.delete(`${this.appAddress}:${order.asset}`)
        f.restUntil = t + ORDER_STUCK_REST_MS
        this.raise(`stuck:${act}:${stuck.match}`, {
          kind: 'order_fill_failed',
          message: `orders ${this.o.ordersAppId}: ${act} of order #${order.id} failed because ${stuck.reason}; such an order rests ${ORDER_STUCK_REST_MS / 3_600_000} h`,
          ordersAppId: this.o.ordersAppId,
          orderId: order.id,
          act,
          error: msg.slice(0, 500),
        })
        return { id: order.id, act, state: 'failed', note: `${stuck.reason} (resting)` }
      }
      // Tinyman refusing the inner swap (its minimum out) is the same race: the pool moved since the read
      const race = RACE.find((s) => msg.includes(s)) ?? (msg.includes(`app=${this.o.tinymanAppId}`) ? 'the pool moved' : undefined)
      if (race !== undefined) {
        if (f.n >= ORDER_MAX_REFUSALS) f.restUntil = t + backoff(f.n - ORDER_MAX_REFUSALS + 1)
        return { id: order.id, act, state: 'refused', note: race }
      }
      f.restUntil = t + backoff(f.n)
      if (f.n >= ORDER_MAX_FAILURES) {
        this.raise(`failed:${act}`, {
          kind: 'order_fill_failed',
          message: `orders ${this.o.ordersAppId}: ${act} of order #${order.id} failed ${f.n} times in a row, resting ${Math.round(backoff(f.n) / 60_000)} min`,
          ordersAppId: this.o.ordersAppId,
          orderId: order.id,
          act,
          error: msg.slice(0, 500),
        })
      }
      return { id: order.id, act, state: 'failed', note: msg.slice(0, 300) }
    }
  }
}
