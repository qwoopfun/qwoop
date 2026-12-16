import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import ordersSpec from '@qwoop/contracts/artifacts/qwoop_orders/QwoopOrders.arc56.json' with { type: 'json' }
import type { QwoopDb } from '@qwoop/db'
import { poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { type Alert, type AlertSink, consoleAlert } from './alert.js'
import { isTransient, type KeeperSigner } from './keeper.js'
import { ALARM_POOLS, recentAlerts } from './poolwatch.js'

/** The app this keeper speaks to (QwoopOrders.version()). */
export const ORDERS_VERSION = 'qwoop-orders/1'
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
/** Under this opt-in reserve (the app's balance less its minimum balance and the orders' funds) the keeper raises orders_reserve_low. */
export const ORDERS_LOW_RESERVE = 2_000_000n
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
export function quoteOut(p: PoolQuote, side: 'buy' | 'sell', amountIn: bigint): bigint {
  const net = amountIn - (amountIn * p.feeBps + BPS - 1n) / BPS
  if (net <= 0n) return 0n
  return side === 'buy' ? (p.reserveAsset * net) / (p.reserveAlgo + net) : (p.reserveAlgo * net) / (p.reserveAsset + net)
}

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
   * At most this many sends that do not go through (refused, failed, network) in one tick (default 3).
   * Counted apart from the sends that go through, so orders that keep failing cannot use up the good
   * orders' budget, nor make the keeper hammer algod.
   */
  maxFailuresPerTick?: number
  /** At most this many holding and balance reads in one tick (default 25); an order whose check would need more waits for the next tick. */
  maxLookupsPerTick?: number
  /** Below this opt-in reserve the keeper raises orders_reserve_low (default ORDERS_LOW_RESERVE, 2 ALGO). */
  lowReserve?: bigint
  /** Below this treasury balance the keeper raises orders_treasury_low (default ORDERS_TREASURY_LOW, 0.2 ALGO). */
  treasuryLow?: bigint
  /** The app's reserve and the treasury's balance are read at most this often (default 5 min). */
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

/** What one tick spent: algod reads for the checks, sends that went through, sends that did not, orders left for the next tick. */
export interface OrdersTickStats {
  lookups: number
  sends: number
  failures: number
  deferred: number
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

const backoff = (n: number) => Math.min(ORDER_REST_MS * 2 ** Math.max(0, n - 1), ORDER_REST_MAX_MS)

/**
 * The limit-order keeper: each tick it lists the QwoopOrders boxes, reads the pools of the orders
 * it holds, fills those the pool now pays at their limit or better, and expires those past their
 * date (each pays the caller its 0.01 ALGO deposit, which covers the fees). It reads the chain and
 * decides; the contract checks everything again, and the composer simulates every call first, so a
 * fill that is no longer possible costs nothing. Anyone may fill or expire: this is the bot that
 * makes sure someone does. It runs in the indexer's process, behind the same leader lock as the
 * launchpad keeper.
 *
 * Cheap orders must never stall the good ones (security review 16 Dec, findings 3 and 9):
 *  - fills go first, expiries after (an expiry only returns funds the owner can also take back);
 *  - before a send, the conditions that make the call fail for sure are checked (the owner not
 *    opted in to the asset or frozen in it, the app's own holding frozen, an empty treasury that a
 *    small fee cannot open) and such orders are skipped without sending. The holdings read for this
 *    are kept a few minutes, and only so many are read per tick;
 *  - sends that do not go through have their own small budget per tick, and the order then rests:
 *    hours when the reason does not change by itself, a growing pause otherwise;
 *  - an alert is raised once per reason per window, never once per order per tick.
 * It also watches the app's opt-in reserve and the treasury (findings 6 and 8).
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
  /** (address:asset) holdings read from algod. */
  private readonly holdings = new Map<string, Holding>()
  /** Per alert reason: when it was last raised and how many were held back since. */
  private readonly alerted = new Map<string, { at: number; held: number }>()
  private treasury: { addr: string; balance: bigint; at: number } | undefined
  private healthAt: number | undefined
  private checked = false
  private halted = false
  private stats: OrdersTickStats = { lookups: 0, sends: 0, failures: 0, deferred: 0 }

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
    this.stats = { lookups: 0, sends: 0, failures: 0, deferred: 0 }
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

    const status = await algod.status().do()
    const now = BigInt((await algod.block(status.lastRound).do()).block.header.timestamp)
    const paused = this.o.paused ? await this.o.paused() : { alarm: false, pools: new Set<string>() }
    const pools = new Map<bigint, { addr: string; quote: PoolQuote | null }>()
    const poolOf = async (asset: bigint) => {
      let p = pools.get(asset)
      if (p === undefined) {
        const addr = new algosdk.LogicSigAccount(poolProgram(this.o.tinymanAppId, asset)).address().toString()
        p = { addr, quote: await this.readPool(addr) }
        pools.set(asset, p)
      }
      return p
    }

    const fills: Candidate[] = []
    const expiries: Candidate[] = []
    for (const order of orders) {
      const f = this.failures.get(order.id)
      if (f !== undefined && f.restUntil > this.now()) continue
      const pool = now >= order.expiresAt ? null : await poolOf(order.asset)
      const v = judgeOrder(order, now, pool?.quote ?? null, paused.alarm || (pool !== null && paused.pools.has(pool.addr)))
      if (v.act === 'fill') fills.push({ order, act: 'fill', quote: v.quote })
      else if (v.act === 'expire') expiries.push({ order, act: 'expire', quote: 0n })
    }
    // orders that never failed first, then oldest first: an order placed earlier is served first when two want the same pool
    const rank = (c: Candidate) => (this.failures.has(c.order.id) ? 1 : 0)
    const turn = (a: Candidate, b: Candidate) => rank(a) - rank(b) || (a.order.id < b.order.id ? -1 : a.order.id > b.order.id ? 1 : 0)

    const out: OrderOutcome[] = []
    const maxSends = this.o.maxSendsPerTick ?? 10
    const maxFailures = this.o.maxFailuresPerTick ?? 3
    // fills first: a fill is what a user waits for; an expiry returns funds the owner can also take back by cancelling
    for (const c of [...fills.sort(turn), ...expiries.sort(turn)]) {
      if (this.halted || this.stats.sends >= maxSends || this.stats.failures >= maxFailures) break
      const blocked = await this.blocker(c)
      if (blocked === 'defer') {
        this.stats.deferred++
        continue
      }
      if (blocked !== null) {
        out.push({ id: c.order.id, act: c.act, state: 'skipped', note: blocked })
        continue
      }
      const r = await this.send(c.order, c.act)
      out.push(r)
      if (r.state === 'done') this.stats.sends++
      else this.stats.failures++
    }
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
    const r = await this.o.algorand.client.algod
      .accountAssetInformation(addr, Number(asset))
      .do()
      .catch((e: unknown) => {
        if (isTransient(e)) throw e
        return null
      })
    const fresh: Holding = { at: t, optedIn: r?.assetHolding !== undefined, frozen: r?.assetHolding?.isFrozen === true }
    this.holdings.set(key, fresh)
    return fresh
  }

  /** True when the treasury holds nothing (so a fee under 0.1 ALGO fails), false when it holds something or is not known yet, null when it must be read again and this tick may read no more. */
  private async treasuryEmpty(): Promise<boolean | null> {
    const tr = this.treasury
    if (tr === undefined || tr.balance > 0n) return false
    if (this.now() - tr.at >= TREASURY_RECHECK_MS) {
      if (this.stats.lookups >= (this.o.maxLookupsPerTick ?? 25)) return null
      this.stats.lookups++
      tr.balance = BigInt((await this.o.algorand.client.algod.accountInformation(tr.addr).exclude('all').do()).amount)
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
   * At most once every healthEveryMs: the app's opt-in reserve (its balance less its minimum balance
   * and the orders' funds) and the treasury's balance, each with its alert. Never stops the tick.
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
      const reserve = free > escrowed ? free - escrowed : 0n
      const lowReserve = this.o.lowReserve ?? ORDERS_LOW_RESERVE
      if (reserve < lowReserve) {
        this.raise('reserve_low', {
          kind: 'orders_reserve_low',
          message: `orders ${this.o.ordersAppId} has ${Number(reserve) / 1e6} ALGO of opt-in reserve (below ${Number(lowReserve) / 1e6}): new tokens cannot get limit orders once it is under 0.1 ALGO; send ALGO to ${this.appAddress}`,
          ordersAppId: this.o.ordersAppId,
          reserve,
          threshold: lowReserve,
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

  /** The open orders: one box list per tick, and only boxes not seen before are read. */
  private async readOrders(): Promise<Order[]> {
    const algod = this.o.algorand.client.algod
    const { boxes } = await algod.getApplicationBoxes(Number(this.o.ordersAppId)).do()
    const live = new Set<string>()
    for (const b of boxes) {
      const key = Buffer.from(b.name).toString('base64')
      live.add(key)
      if (this.known.has(key)) continue
      const box = await algod.getApplicationBoxByName(Number(this.o.ordersAppId), b.name).do()
      const order = decodeOrder(b.name, box.value)
      if (order !== null) this.known.set(key, order)
    }
    for (const key of this.known.keys()) {
      if (!live.has(key)) {
        this.failures.delete(this.known.get(key)!.id)
        this.known.delete(key)
      }
    }
    return [...this.known.values()]
  }

  private async readPool(addr: string): Promise<PoolQuote | null> {
    const info = await this.o.algorand.client.algod
      .accountApplicationInformation(addr, Number(this.o.tinymanAppId))
      .do()
      .catch((e: unknown) => {
        if (isTransient(e)) throw e
        return null
      })
    const kv = info?.appLocalState?.keyValue
    if (!kv) return null
    const v = new Map<string, bigint>()
    for (const e of kv) v.set(Buffer.from(e.key).toString('latin1'), BigInt(e.value.uint ?? 0))
    const reserveAsset = v.get('asset_1_reserves')
    const reserveAlgo = v.get('asset_2_reserves')
    const feeBps = v.get('total_fee_share')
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
