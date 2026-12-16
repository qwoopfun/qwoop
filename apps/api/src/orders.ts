import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import ordersSpec from '@qwoop/contracts/artifacts/qwoop_orders/QwoopOrders.arc56.json' with { type: 'json' }
import algosdk from 'algosdk'
import { z } from 'zod'
import type { LaunchRef } from './launch.js'
import { address } from './routes/public.js'
import { type RetryOptions, sameProgram, withRetry } from './startup.js'

/**
 * QwoopOrders (limit orders, qwoop-orders/1) through the transaction builder (routes/tx.ts): the
 * groups that place and cancel an order, built here, then kept, checked and sent there like every
 * other group (the same byte-for-byte check, quote caps and fee sponsor). Off (the methods answer
 * 404) until QWOOP_ORDERS_APP_ID is set.
 *
 * The contract (contracts/smart_contracts/qwoop_orders) is immutable and has no admin. An order
 * holds what it sells (ALGO for a buy, the token for a sell) until anyone fills it at its limit or
 * better on the token's Tinyman v2 pool (the keeper in apps/indexer does, src/orders.ts there), its
 * owner cancels it, or it expires. The groups:
 *   placeOrder, buy:   [owner opt-in to the token,] [optIn(asset),] pay amountIn + placeCost, placeBuy(asset, minOut, expiresAt)
 *   placeOrder, sell:  [optIn(asset),] axfer amountIn, pay placeCost, placeSell(minOut, expiresAt)
 *   cancelOrder:       [owner opt-in to the token, a sell whose owner left it,] cancel(id)
 * then the sponsor's fee carrier when it pays. optIn is the contract's own holding of a token it has
 * never traded, paid from its reserve (never by the user, never from the orders' funds). The owner's
 * opt-in on a buy is where the fill sends the tokens: without it the keeper could never fill it.
 */

export const ORDERS_METHODS = ['placeOrder', 'cancelOrder'] as const
export type OrdersMethod = (typeof ORDERS_METHODS)[number]
export const isOrdersMethod = (m: string): m is OrdersMethod => (ORDERS_METHODS as readonly string[]).includes(m)

/** The contract's limits (qwoop-orders/1). */
export const MAX_ORDER_SECONDS = 2_592_000n
export const MIN_ORDER_ALGO = 1_000_000n
export const EXEC_DEPOSIT = 10_000n
export const FEE_BPS = 100n
/**
 * The expiry a request may ask for: at least a minute ahead (the contract compares it with the last
 * block's time, which trails the clock) and an hour short of the 30-day cap (the same, the other way).
 */
export const MIN_ORDER_AHEAD_SECONDS = 60n
export const CAP_MARGIN_SECONDS = 3_600n
/** The least ALGO the token's pool must hold for an order on it (the Terminal's own floor, routes/tx.ts). */
export const MIN_ORDER_POOL_ALGO = 50_000_000n

export { ordersSpec }

/** Box MBR: 2,500 + 400 x (key + value) microAlgo (the protocol's current numbers). */
const boxMbr = (bytes: bigint) => 2_500n + 400n * bytes
/** An order's box ("o" + 8-byte id, an 80-byte OrderRecord) plus the execution deposit: what placeCost() returns today. */
export const PROTOCOL_PLACE_COST = boxMbr(1n + 8n + 80n) + EXEC_DEPOSIT
export const ORDER_BOX_MBR = boxMbr(1n + 8n + 80n)

type Compose = (o: { minOut: bigint; out?: bigint | null; mainFee: bigint; carrier: { sender: string; fee: bigint } | null }) => Promise<{ txns: algosdk.Transaction[]; mainIdx: number }>
export interface OrdersPlan {
  compose: Compose
  trade: (simOut: bigint | null) => bigint | null
  slippage: boolean
  output: (r: algosdk.modelsv2.PendingTransactionResponse) => bigint | null
  launch: LaunchRef | null
}

export type OrderSide = 'buy' | 'sell'

/** One order as its box holds it (the contract's OrderRecord). */
export interface OrderRecord {
  owner: string
  side: OrderSide
  asset: bigint
  /** microALGO for a buy, base units of the token for a sell. */
  amountIn: bigint
  /** Base units of the token for a buy, microALGO to the owner (after the fee) for a sell. */
  minOut: bigint
  expiresAt: bigint
  createdAt: bigint
}

const u64 = (b: Uint8Array, at: number) => algosdk.bytesToBigInt(b.subarray(at, at + 8))

export function decodeOrderRecord(v: Uint8Array): OrderRecord {
  if (v.length !== 80) throw new Error(`order box has ${v.length} bytes, expected 80`)
  const side = u64(v, 32)
  if (side !== 0n && side !== 1n) throw new Error(`order box has side ${side}`)
  return { owner: algosdk.encodeAddress(v.subarray(0, 32)), side: side === 0n ? 'buy' : 'sell', asset: u64(v, 40), amountIn: u64(v, 48), minOut: u64(v, 56), expiresAt: u64(v, 64), createdAt: u64(v, 72) }
}

/** The box of order `id`: "o" + the id as 8 bytes, big-endian. */
export const orderBoxName = (id: bigint): Uint8Array => new Uint8Array([0x6f, ...algosdk.bigIntToBytes(id, 8)])
/** The order id a box name holds, or null when the box is not an order's. */
export function orderIdOf(name: Uint8Array): bigint | null {
  return name.length === 9 && name[0] === 0x6f ? algosdk.bytesToBigInt(name.subarray(1)) : null
}

const ABI_RETURN = Buffer.from('151f7c75', 'hex')
/** A uint64 ABI return value (the new order's id), or null. */
function returnU64(r: algosdk.modelsv2.PendingTransactionResponse): bigint | null {
  const last = (r.logs ?? []).at(-1)
  if (last === undefined || last.length !== 12 || !Buffer.from(last.slice(0, 4)).equals(ABI_RETURN)) return null
  return algosdk.bytesToBigInt(last.slice(4))
}

/** Whether an app runs this build's QwoopOrders code. */
export const isOrdersProgram = (onChain: Uint8Array): boolean => sameProgram(onChain, ordersSpec.byteCode.approval)

/**
 * Before serving: QWOOP_ORDERS_APP_ID must be this build's QwoopOrders. A wrong id would have the API
 * build groups that pay another app, and list its lookalike boxes as orders. Throws with the reason.
 */
export async function ordersStartupCheck(algod: Pick<algosdk.Algodv2, 'getApplicationByID'>, appId: bigint, retry?: RetryOptions): Promise<void> {
  let approval: Uint8Array | undefined
  try {
    approval = (await withRetry(() => algod.getApplicationByID(appId).do(), retry)).params?.approvalProgram
  } catch (e) {
    throw new Error(`orders app ${appId} (QWOOP_ORDERS_APP_ID) could not be read from the node: ${(e as Error).message}`)
  }
  if (approval === undefined || !isOrdersProgram(approval)) throw new Error(`orders app ${appId} (QWOOP_ORDERS_APP_ID) runs other code than this build's QwoopOrders artifact`)
}

function isNotFound(e: unknown): boolean {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null
  return Number(o?.response?.status ?? o?.status) === 404
}

/** How long placeCost is kept: it changes only with the network's minimum balances. */
const COST_TTL_MS = 3_600_000
/** The open-order list is read again after this long (one algod call; only new boxes are read). */
const BOOK_TTL_MS = 3_000
/** New order boxes read per refresh at most: a burst of orders fills in over a few refreshes. */
const BOOK_FRESH_MAX = 200

export interface OpenOrder extends OrderRecord {
  id: bigint
}

/** Reads QwoopOrders' chain state (its boxes, counter, placeCost) for the builder and the routes. */
export class OrdersReader {
  readonly client: AppClient
  private cost: { at: number; v: Promise<bigint> } | null = null
  /** Open orders by id: an order's box never changes while it exists, and an id is never reused. */
  private readonly book = new Map<bigint, OrderRecord>()
  private listed: { at: number; v: Promise<OpenOrder[]> } | null = null

  constructor(
    private readonly algorand: AlgorandClient,
    readonly appId: bigint,
  ) {
    this.client = algorand.client.getAppClientById({ appSpec: JSON.stringify(ordersSpec), appId })
  }

  get address(): string {
    return this.client.appAddress.toString()
  }

  /** placeCost as last read from the contract, or null before the first read. */
  async knownPlaceCost(): Promise<bigint | null> {
    return this.cost === null ? null : this.cost.v.catch(() => null)
  }

  /**
   * placeCost(), the exact payment on top of a buy's ALGO (all of a sell's payment): the order box's
   * minimum balance plus the execution deposit, from the contract's own readonly method. A
   * simulation: nothing is sent, but its fee must be payable, so `sender` is the wallet placing the order.
   */
  placeCost(sender: string): Promise<bigint> {
    if (this.cost !== null && Date.now() - this.cost.at < COST_TTL_MS) return this.cost.v
    const v = (async () => {
      const r = await this.algorand
        .newGroup()
        .addAppCallMethodCall(await this.client.params.call({ method: 'placeCost', args: [], sender, staticFee: microAlgo(1_000) }))
        .simulate({ skipSignatures: true, allowUnnamedResources: true })
      const c = r.returns?.[0]?.returnValue
      if (typeof c !== 'bigint') throw new Error('the orders app returned no placeCost')
      return c
    })()
    this.cost = { at: Date.now(), v }
    v.catch(() => {
      if (this.cost?.v === v) this.cost = null
    })
    return v
  }

  /** Whether the contract holds the token already: no optIn in the group then. */
  async isOptedIn(asset: bigint): Promise<boolean> {
    try {
      await this.algorand.client.algod.accountAssetInformation(this.address, asset).do()
      return true
    } catch (e) {
      if (isNotFound(e)) return false
      throw e
    }
  }

  /** An order from its box, or null when there is none (never placed, or closed: the box is deleted). */
  async order(id: bigint): Promise<OrderRecord | null> {
    try {
      const b = await this.algorand.client.algod.getApplicationBoxByName(this.appId, orderBoxName(id)).do()
      return decodeOrderRecord(b.value)
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  /** The contract's counter (global "n"): the id the next order gets. */
  async orderCount(): Promise<bigint> {
    const a = await this.algorand.client.algod.getApplicationByID(this.appId).do()
    for (const kv of a.params?.globalState ?? []) if (Buffer.from(kv.key).toString() === 'n') return BigInt(kv.value.uint)
    return 0n
  }

  /**
   * The latest block's timestamp (unix seconds): the clock the contract checks expiries against. The
   * wall clock stands in when the node does not answer.
   */
  async chainNow(): Promise<bigint> {
    try {
      const algod = this.algorand.client.algod
      const s = await algod.status().do()
      return BigInt((await algod.block(s.lastRound).headerOnly(true).do()).block.header.timestamp)
    } catch {
      return BigInt(Math.floor(Date.now() / 1000))
    }
  }

  /** Drops the open-order list, so the next read goes to the chain (after an order this API sent confirmed). */
  invalidate(): void {
    this.listed = null
  }

  /**
   * Every open order, oldest first: the app's box list (one algod call, at most every BOOK_TTL_MS),
   * then only the boxes not read before. A closed order's box is gone from the list, so it leaves here too.
   */
  open(): Promise<OpenOrder[]> {
    if (this.listed !== null && Date.now() - this.listed.at < BOOK_TTL_MS) return this.listed.v
    const v = (async () => {
      const r = await this.algorand.client.algod.getApplicationBoxes(this.appId).do()
      const ids = new Set<bigint>()
      for (const b of r.boxes) {
        const id = orderIdOf(b.name)
        if (id !== null) ids.add(id)
      }
      for (const id of [...this.book.keys()]) if (!ids.has(id)) this.book.delete(id)
      const fresh = [...ids].filter((id) => !this.book.has(id)).sort((a, b) => (a < b ? -1 : 1)).slice(0, BOOK_FRESH_MAX)
      for (let i = 0; i < fresh.length; i += 8) {
        await Promise.all(
          fresh.slice(i, i + 8).map(async (id) => {
            const rec = await this.order(id)
            if (rec !== null) this.book.set(id, rec)
          }),
        )
      }
      return [...this.book].map(([id, rec]) => ({ id, ...rec })).sort((a, b) => (a.id < b.id ? -1 : 1))
    })()
    this.listed = { at: Date.now(), v }
    v.catch(() => {
      if (this.listed?.v === v) this.listed = null
    })
    return v
  }
}

const readers = new WeakMap<AlgorandClient, Map<bigint, OrdersReader>>()
/**
 * The one OrdersReader of an app on a client: the builder and the read routes share it, so an order
 * the API just placed or cancelled shows in the lists at once (the builder invalidates the list).
 */
export function ordersReader(algorand: AlgorandClient, appId: bigint): OrdersReader {
  let m = readers.get(algorand)
  if (m === undefined) readers.set(algorand, (m = new Map()))
  let r = m.get(appId)
  if (r === undefined) m.set(appId, (r = new OrdersReader(algorand, appId)))
  return r
}

export interface OrdersDeps {
  algorand: AlgorandClient
  appId: bigint
  /** A refusal shown to the user (routes/tx.ts' Refused). */
  refuse: (message: string) => Error
  /** The fee and validity window of a transaction in the group (routes/tx.ts' fee()). */
  fee: (v: bigint) => { staticFee: ReturnType<typeof microAlgo>; validityWindow: bigint }
  /** The token's Tinyman v2 pool reserves, or null when it has none (routes/tx.ts' tinymanNow). */
  pool: (asset: bigint) => Promise<{ algo: bigint; token: bigint } | null>
  /** Why buys into the token's pool are held by the reserve watch right now, or null (routes/tx.ts). */
  buyHeld: (asset: bigint) => Promise<string | null>
  /** Unix seconds now: by default the latest block's timestamp (tests may pass their own). */
  now?: () => Promise<bigint>
}

/** Order boxes a place group names: the id the quote saw and the next ones, so orders placed by others meanwhile do not break it. */
const ORDER_BOX_REFS = 4

const assetField = z.coerce.bigint().min(1n).max(2n ** 63n - 1n)
const u64Field = z.coerce.bigint().min(1n).max(2n ** 64n - 1n)
const orderIdField = z.coerce.bigint().min(0n).max(2n ** 63n - 1n)
const unixField = z.coerce.bigint().min(1n).max(2n ** 40n)

/**
 * The plans of the two order methods. Checks the request against the chain before anything is
 * simulated, so the common mistakes get a plain answer; the contract checks it all again.
 */
export function ordersPlanner(d: OrdersDeps): { reader: OrdersReader; plan: (method: OrdersMethod, body: unknown) => Promise<OrdersPlan> } {
  const { algorand, refuse, fee } = d
  const algod = algorand.client.algod
  const reader = ordersReader(algorand, d.appId)
  const app = reader.address
  const now = d.now ?? (() => reader.chainNow())
  const carry = (g: ReturnType<AlgorandClient['newGroup']>, carrier: { sender: string; fee: bigint } | null) => {
    if (carrier) g.addPayment({ sender: carrier.sender, receiver: carrier.sender, amount: microAlgo(0), ...fee(carrier.fee) })
  }
  /** The account's holding of the token, or null when it is not opted in. */
  const holding = async (who: string, asset: bigint): Promise<{ amount: bigint; frozen: boolean } | null> => {
    try {
      const h = (await algod.accountAssetInformation(who, asset).do()).assetHolding
      return { amount: h?.amount ?? 0n, frozen: h?.isFrozen === true }
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  async function plan(method: OrdersMethod, body: unknown): Promise<OrdersPlan> {
    switch (method) {
      case 'placeOrder': {
        const b = z.object({ sender: address, assetId: assetField, side: z.enum(['buy', 'sell']), amountIn: u64Field, minOut: u64Field, expiresAt: unixField }).parse(body)
        const t = await now()
        if (b.expiresAt < t + MIN_ORDER_AHEAD_SECONDS) throw refuse('The expiry must be in the future.')
        if (b.expiresAt > t + MAX_ORDER_SECONDS - CAP_MARGIN_SECONDS) throw refuse('An order can last at most 30 days.')
        const p = await d.pool(b.assetId)
        if (p === null || p.algo === 0n || p.token === 0n) throw refuse('This token has no Tinyman v2 pool with ALGO. Limit orders fill on Tinyman v2 only.')
        if (p.algo < MIN_ORDER_POOL_ALGO) throw refuse(`This token's Tinyman pool holds under ${MIN_ORDER_POOL_ALGO / 1_000_000n} ALGO: too thin for an order to fill safely.`)
        const buy = b.side === 'buy'
        if (buy) {
          if (b.amountIn < MIN_ORDER_ALGO) throw refuse(`A limit buy spends at least ${MIN_ORDER_ALGO / 1_000_000n} ALGO.`)
          const held = await d.buyHeld(b.assetId)
          if (held !== null) throw refuse(held)
        } else {
          if (b.minOut < MIN_ORDER_ALGO) throw refuse(`A limit sell must bring at least ${MIN_ORDER_ALGO / 1_000_000n} ALGO.`)
          // the contract refuses these too: said plainly before any simulation
          const a = (await algod.getAssetByID(b.assetId).do()).params
          if (a === undefined) throw refuse('This token could not be read from the chain.')
          const set = (v: unknown) => v !== undefined && v !== null && String(v) !== '' && String(v) !== algosdk.ALGORAND_ZERO_ADDRESS_STRING
          if (set(a.freeze)) throw refuse('This token has a freeze address, which could freeze every sell order in the contract. Limit sells are off for it; limit buys still work.')
          if (set(a.clawback)) throw refuse('This token has a clawback address, which could take the tokens out of the contract. Limit sells are off for it; limit buys still work.')
          if (a.defaultFrozen === true) throw refuse('This token is frozen by default. Limit sells are off for it; limit buys still work.')
          const h = await holding(b.sender, b.assetId)
          if (h === null || h.amount < b.amountIn) throw refuse('That is more than you hold of this token.')
          if (h.frozen) throw refuse('Your holding of this token is frozen, so it cannot move.')
        }
        const [cost, ready, n, ownerIn] = await Promise.all([reader.placeCost(b.sender), reader.isOptedIn(b.assetId), reader.orderCount(), buy ? holding(b.sender, b.assetId) : Promise.resolve(null)])
        // a filled buy sends the tokens to the owner, who must hold the token for that
        const ownerOptIn = buy && ownerIn === null
        const boxReferences = Array.from({ length: ORDER_BOX_REFS }, (_, k) => ({ appId: d.appId, name: orderBoxName(n + BigInt(k)) }))
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = algorand.newGroup()
          if (ownerOptIn) g.addAssetOptIn({ sender: b.sender, assetId: b.assetId, ...fee(0n) })
          // the contract's own holding of a new token, paid from its reserve (an inner transaction the main fee covers)
          if (!ready) g.addAppCallMethodCall(await reader.client.params.call({ method: 'optIn', args: [b.assetId], sender: b.sender, assetReferences: [b.assetId], ...fee(0n) }))
          if (buy) {
            const pay = await algorand.createTransaction.payment({ sender: b.sender, receiver: app, amount: microAlgo(b.amountIn + cost), ...fee(0n) })
            g.addAppCallMethodCall(await reader.client.params.call({ method: 'placeBuy', args: [pay, b.assetId, b.minOut, b.expiresAt], sender: b.sender, assetReferences: [b.assetId], boxReferences, ...fee(mainFee) }))
          } else {
            const axfer = await algorand.createTransaction.assetTransfer({ sender: b.sender, receiver: app, assetId: b.assetId, amount: b.amountIn, ...fee(0n) })
            const pay = await algorand.createTransaction.payment({ sender: b.sender, receiver: app, amount: microAlgo(cost), ...fee(0n) })
            g.addAppCallMethodCall(await reader.client.params.call({ method: 'placeSell', args: [axfer, pay, b.minOut, b.expiresAt], sender: b.sender, assetReferences: [b.assetId], boxReferences, ...fee(mainFee) }))
          }
          carry(g, carrier)
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: (ownerOptIn ? 1 : 0) + (ready ? 0 : 1) + (buy ? 1 : 2) }
        }
        // nothing is traded yet: the sponsor treats it as a non-trade group (its daily cap per address)
        return { compose, trade: () => null, slippage: false, output: returnU64, launch: null }
      }
      case 'cancelOrder': {
        const b = z.object({ sender: address, orderId: orderIdField }).parse(body)
        const rec = await reader.order(b.orderId)
        if (rec === null) throw refuse('This order is not open any more: it was filled, cancelled or expired.')
        if (rec.owner !== b.sender) throw refuse('Only the wallet that placed this order can cancel it.')
        // a sell's tokens come back to the owner, who must hold the token (an owner who left it opts in again here)
        const optIn = rec.side === 'sell' && (await holding(b.sender, rec.asset)) === null
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = algorand.newGroup()
          if (optIn) g.addAssetOptIn({ sender: b.sender, assetId: rec.asset, ...fee(0n) })
          g.addAppCallMethodCall(await reader.client.params.call({ method: 'cancel', args: [b.orderId], sender: b.sender, assetReferences: [rec.asset], boxReferences: [{ appId: d.appId, name: orderBoxName(b.orderId) }], ...fee(mainFee) }))
          carry(g, carrier)
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: optIn ? 1 : 0 }
        }
        return { compose, trade: () => null, slippage: false, output: () => null, launch: null }
      }
    }
  }

  return { reader, plan }
}
