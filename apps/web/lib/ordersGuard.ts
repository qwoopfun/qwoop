import algosdk from 'algosdk'
import { type ChainPool, readAssetDecimals, readOptedIn, readPoolOrNull } from './chain'
import { decodeExact } from './exactTxn'
import { GroupRefused, KNOWN_APPS, checkFeeCap, checkNoNotes, checkValidity, checkWhole, tinymanPool } from './guard'
import { IMMEDIATE_KEEP_BPS, OPT_IN_COST, ORDERS_APP, PLACE_COST, fillQuote, guardMinOutFloor } from './orders'

/**
 * The guard for QwoopOrders groups (place a limit buy or sell, cancel an order), the same line of
 * defence as lib/guard.ts: before the wallet sees a group the API built, the browser checks it
 * against the orders app id baked into the build and against what the user asked for. Every
 * transaction the user signs must:
 *   - be sent by the connected account, never rekey it, never close it out or close out an asset;
 *   - be a payment, an asset transfer or an app call, and call only the orders app, with NoOp;
 *   - pay ALGO only to the orders app's address: exactly a buy's ALGO plus the contract's placeCost
 *     (the order's storage and execution deposit), or exactly placeCost for a sell, and, on the first
 *     order on a token, exactly OPT_IN_COST (0.1 ALGO) right before the contract's optIn of that token;
 *   - send tokens only to the orders app (a sell: the token and amount typed), or opt the account
 *     itself in to the token of the order (0 tokens, to itself); never a clawback;
 * and the group must do exactly what was asked: one placeBuy or placeSell with the token, amount,
 * minimum out and expiry the form shows (at most one optIn of that token by the contract, carried by
 * the user's payment of exactly OPT_IN_COST: qwoop-orders/2 has no reserve, and a payment of 0.1 ALGO
 * to the contract goes through only tied to that optIn), or one cancel of the order the button belongs
 * to. The group id,
 * network, fee carrier and total fee are checked as for any group (checkWhole), and so is the short
 * validity window (checkValidity, against the round lib/txGuard.ts reads). No transaction may carry a
 * note (the API writes none), and the fees the user pays are capped for what an orders call costs
 * (feeCapFor with ORDERS_INNER), not only by the general MAX_USER_FEE.
 *
 * The minimum out is the limit itself: a compromised API that lowered it would fill the order at a
 * worse price than the one typed, so it must equal what the form computed, to the unit.
 *
 * The form's numbers must not rest on the API either. For a placed order the guard reads the token's
 * decimals and its Tinyman v2 pool from a public node (readOrdersMarket, never the API) and refuses
 *   - decimals other than the ones the form worked the minimum out with (an API that lied about them
 *     would turn "100 ALGO at 0.001" into an order for 10^6 times fewer tokens);
 *   - a minimum out under 99% of what the pool would give the order now (less a 0.5% allowance for
 *     the pool moving since the form read it): an order priced through the market fills at once,
 *     and with a lower minimum a bot could sandwich the fill down to it.
 */

export type OrdersIntent =
  /** `decimals`: the token's decimals the form worked the minimum out with (it reads them from the chain). */
  | { kind: 'placeBuy'; asset: bigint; algoIn: bigint; minOut: bigint; expiresAt: bigint; decimals: number }
  | { kind: 'placeSell'; asset: bigint; tokensIn: bigint; minOut: bigint; expiresAt: bigint; decimals: number }
  | { kind: 'cancelOrder'; orderId: bigint; asset: bigint }

/** The token as the chain has it now: its decimals and its Tinyman v2 pool (null when it has none). */
export interface OrdersMarket {
  decimals: number
  pool: ChainPool | null
  /**
   * Whether the orders contract holds the token already; false: the next order pays its opt-in
   * (OPT_IN_COST). Left out when not read (LocalNet, tests). For the form only: the guard does not
   * need it (the contract refuses an optIn it holds, and a group without one it needs).
   */
  appOptedIn?: boolean
}

/**
 * Reads the token's decimals and its one Tinyman v2 pool (the pool QwoopOrders computes itself) from
 * the public node of `network`, never from the API. ChainUnreadable when the node does not answer.
 */
export async function readOrdersMarket(network: string, asset: bigint): Promise<OrdersMarket> {
  const tinyman = KNOWN_APPS.tinyman
  if (tinyman === null) throw new GroupRefused('This site was built without the Tinyman app id, so it cannot price this order. Nothing was sent.')
  const orders = ORDERS_APP
  const [decimals, pool, appOptedIn] = await Promise.all([
    readAssetDecimals(network, asset),
    readPoolOrNull(network, tinyman, tinymanPool(tinyman, asset), asset),
    orders === null ? Promise.resolve(undefined) : readOptedIn(network, algosdk.getApplicationAddress(orders).toString(), asset),
  ])
  return { decimals, pool, ...(appOptedIn !== undefined ? { appOptedIn } : {}) }
}

/**
 * LocalNet only (no public node): whether the orders contract holds the token, through the wallet's
 * own algod. Undefined when it cannot tell. For the form's note on the opt-in cost, nothing else.
 */
export async function readAppOptedInVia(algod: algosdk.Algodv2, asset: bigint): Promise<boolean | undefined> {
  if (ORDERS_APP === null) return undefined
  try {
    await algod.accountAssetInformation(algosdk.getApplicationAddress(ORDERS_APP).toString(), asset).do()
    return true
  } catch (e) {
    const status = Number((e as { response?: { status?: unknown }; status?: unknown } | null)?.response?.status ?? (e as { status?: unknown } | null)?.status)
    return status === 404 ? false : undefined
  }
}

/**
 * The most inner transactions one orders group needs: optIn sends 1 (the contract's opt-in), cancel 2
 * (the refund of the tokens or ALGO and of the box), placeBuy and placeSell none; one more to spare.
 */
export const ORDERS_INNER = 3n

const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
export const ORDERS_SELECTOR = {
  optIn: sel('optIn(pay,uint64)void'),
  placeBuy: sel('placeBuy(pay,uint64,uint64,uint64)uint64'),
  placeSell: sel('placeSell(axfer,pay,uint64,uint64)uint64'),
  cancel: sel('cancel(uint64)void'),
}
const eq = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((v, i) => v === b[i])
const argU64 = (a: Uint8Array | undefined): bigint | null => (a !== undefined && a.length === 8 ? algosdk.bytesToBigInt(a) : null)
const refuse = (what: string) => new GroupRefused(`${what} Nothing was sent.`)

export interface OrdersGuardOpts {
  /** The orders app id; the build's NEXT_PUBLIC_QWOOP_ORDERS_APP_ID by default. */
  orders?: bigint | null
  /** base64 genesis hash every transaction must carry; undefined on LocalNet. */
  genesisHash?: string
  /** The current round read from a public node (lib/chain.ts readRound); undefined on LocalNet (only the window's width and the lease are checked). */
  round?: bigint
  /**
   * The token read from the chain (readOrdersMarket) for a placed order; null only on LocalNet, which
   * has no public node. Left out, a placed order is refused.
   */
  market?: OrdersMarket | null
}

/** The user's request (the button's own body, never the API's answer) as an orders intent. */
export function ordersIntent(method: string, body: Record<string, unknown>): OrdersIntent {
  const big = (v: unknown, what: string): bigint => {
    if (typeof v === 'bigint' && v >= 0n) return v
    if ((typeof v === 'string' && /^\d{1,20}$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return BigInt(v)
    throw refuse(`The site could not read the ${what} of this order.`)
  }
  switch (method) {
    case 'placeOrder': {
      const asset = big(body.assetId, 'token')
      const minOut = big(body.minOut, 'price')
      const expiresAt = big(body.expiresAt, 'expiry')
      const decimals = body.decimals
      if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 19) throw refuse("The site could not read the token's decimals for this order.")
      if (body.side === 'buy') return { kind: 'placeBuy', asset, algoIn: big(body.amountIn, 'amount'), minOut, expiresAt, decimals }
      if (body.side === 'sell') return { kind: 'placeSell', asset, tokensIn: big(body.amountIn, 'amount'), minOut, expiresAt, decimals }
      throw refuse('The site could not read the side of this order.')
    }
    case 'cancelOrder':
      return { kind: 'cancelOrder', orderId: big(body.orderId, 'number'), asset: big(body.assetId, 'token') }
    default:
      throw refuse(`The site does not know what "${method}" should do.`)
  }
}

/** Throws GroupRefused with a plain reason when an orders group breaks a rule above. */
export function checkOrdersGroup(blobs: Uint8Array[], signIndexes: number[], me: string, intent: OrdersIntent, opts: OrdersGuardOpts = {}): void {
  const orders = opts.orders === undefined ? ORDERS_APP : opts.orders
  if (orders === null) throw refuse('This site was built without the orders app id, so it cannot check what you sign.')
  const txns = blobs.map((b) => {
    const t = decodeExact(b)
    if (t === null) throw refuse('A transaction in this group is not written the standard way, so your wallet could read it differently than this check did.')
    return t
  })
  checkWhole(txns, signIndexes, me, opts.genesisHash)
  checkValidity(txns, opts.round)
  // apps/api/src/orders.ts writes no note, and the calls send at most ORDERS_INNER inner transactions
  checkNoNotes(txns)
  checkFeeCap(txns, signIndexes, ORDERS_INNER)
  const app = algosdk.getApplicationAddress(orders).toString()

  const mine = signIndexes.map((i) => {
    const t = txns[i]
    if (t === undefined) throw new GroupRefused('The wallet was asked to sign a transaction that is not in the group.')
    return { i, t }
  })
  for (const { t } of mine) {
    if (t.sender.toString() !== me) throw refuse('A transaction in this group is not from your account.')
    if (t.rekeyTo !== undefined) throw refuse('A transaction in this group would hand control of your account to another key.')
    switch (t.type) {
      case algosdk.TransactionType.pay: {
        const p = t.payment!
        if (p.closeRemainderTo !== undefined) throw refuse('A payment in this group would empty your account.')
        if (p.receiver.toString() !== app) throw refuse('A payment in this group goes to an address that is not the Qwoop orders contract.')
        break
      }
      case algosdk.TransactionType.axfer: {
        const a = t.assetTransfer!
        if (a.closeRemainderTo !== undefined) throw refuse('An asset transfer in this group would close out your tokens.')
        if (a.assetSender !== undefined) throw refuse('An asset clawback is not something Qwoop asks for.')
        if (a.assetIndex !== intent.asset) throw refuse('A token transfer in this group is for a different token than the order.')
        const toApp = a.receiver.toString() === app
        const optIn = a.receiver.toString() === me && a.amount === 0n
        if (!toApp && !optIn) throw refuse('A token transfer in this group goes to an address that is not the Qwoop orders contract.')
        break
      }
      case algosdk.TransactionType.appl: {
        const c = t.applicationCall!
        if (c.onComplete !== algosdk.OnApplicationComplete.NoOpOC) throw refuse('An app call in this group does more than a plain call.')
        if (c.appIndex !== orders) throw refuse('An app call in this group is not to the Qwoop orders contract.')
        if (c.access.length > 0) throw refuse('An app call in this group carries an access list, which Qwoop never uses.')
        break
      }
      default:
        throw refuse(`Qwoop never asks you to sign a "${t.type}" transaction.`)
    }
  }

  const calls = mine.filter(({ t }) => t.type === algosdk.TransactionType.appl)
  const pays = mine.filter(({ t }) => t.type === algosdk.TransactionType.pay)
  const axfers = mine.filter(({ t }) => t.type === algosdk.TransactionType.axfer)
  const optIns = axfers.filter(({ t }) => t.assetTransfer!.receiver.toString() === me)
  const args = (c: { t: algosdk.Transaction }) => c.t.applicationCall!.appArgs
  const signed = new Set(signIndexes)
  /** The transaction an ABI call takes as an argument: right before it in the group, and signed by the user. */
  const before = (i: number, k: number) => (signed.has(i - k) ? txns[i - k] : undefined)
  /**
   * The contract's own opt-in to the token, at most once, before the order, carried by the user's
   * payment of exactly OPT_IN_COST right before it (the optIn's pay argument). Returns how many (0 or 1).
   */
  const appOptIns = () => {
    const o = calls.filter((c) => eq(args(c)[0], ORDERS_SELECTOR.optIn))
    if (o.length > 1) throw refuse('This group opts the orders contract in more than once.')
    for (const c of o) {
      if (argU64(args(c)[1]) !== intent.asset) throw refuse('This group opts the orders contract in to a different token than the order.')
      const p = before(c.i, 1)
      if (p === undefined || p.type !== algosdk.TransactionType.pay || p.payment!.receiver.toString() !== app) throw refuse("The payment for the orders contract's opt-in to this token is missing or goes elsewhere.")
      if (p.payment!.amount !== OPT_IN_COST) throw refuse(`This group pays ${Number(p.payment!.amount) / 1e6} ALGO for the orders contract to hold this token, not the ${Number(OPT_IN_COST) / 1e6} ALGO it takes.`)
    }
    return o.length
  }
  /** The order against the chain: the form's decimals, and a minimum out not far under the pool's quote now. */
  const againstChain = (side: 'buy' | 'sell', amountIn: bigint, minOut: bigint, decimals: number) => {
    const m = opts.market
    if (m === undefined) throw refuse('The token could not be read from the chain to check this order.')
    if (m === null) return // LocalNet: no public node to read
    if (m.decimals !== decimals) throw refuse(`This order was worked out with ${decimals} decimals, but the token has ${m.decimals} on chain.`)
    if (m.pool === null) throw refuse('This token has no Tinyman v2 pool for an order to fill on.')
    const quote = fillQuote(side, amountIn, m.pool)
    if (minOut < guardMinOutFloor(quote))
      throw refuse(`At this price the order would fill right away, for less than ${Number(IMMEDIATE_KEEP_BPS) / 100}% of what the pool pays now. Check the price and try again.`)
  }

  switch (intent.kind) {
    case 'placeBuy': {
      const place = calls.filter((c) => eq(args(c)[0], ORDERS_SELECTOR.placeBuy))
      const opted = appOptIns()
      if (place.length !== 1 || calls.length !== 1 + opted) throw refuse('This group should hold exactly one limit buy.')
      const c = place[0]!
      const a = args(c)
      if (argU64(a[1]) !== intent.asset) throw refuse('This order is for a different token than the one on screen.')
      if (argU64(a[2]) !== intent.minOut) throw refuse('This order has a different price than the one you typed.')
      if (argU64(a[3]) !== intent.expiresAt) throw refuse('This order has a different expiry than the one shown.')
      const p = before(c.i, 1)
      if (p === undefined || p.type !== algosdk.TransactionType.pay || p.payment!.receiver.toString() !== app) throw refuse('The payment for this order is missing or goes elsewhere.')
      const amt = p.payment!.amount
      if (amt !== intent.algoIn + PLACE_COST) throw refuse(`This order would take ${Number(amt) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed and its ${Number(PLACE_COST) / 1e6} ALGO deposit.`)
      // the order's payment, and the opt-in's when the group opts the contract in (checked above)
      if (pays.length !== 1 + opted) throw refuse('This group pays more than one order takes.')
      // a buy sends no tokens: at most the account's own opt-in to the token it buys
      if (axfers.length !== optIns.length || optIns.length > 1) throw refuse('A limit buy does not send tokens out of your wallet.')
      againstChain('buy', intent.algoIn, intent.minOut, intent.decimals)
      return
    }
    case 'placeSell': {
      const place = calls.filter((c) => eq(args(c)[0], ORDERS_SELECTOR.placeSell))
      const opted = appOptIns()
      if (place.length !== 1 || calls.length !== 1 + opted) throw refuse('This group should hold exactly one limit sell.')
      const c = place[0]!
      const a = args(c)
      if (argU64(a[1]) !== intent.minOut) throw refuse('This order has a different price than the one you typed.')
      if (argU64(a[2]) !== intent.expiresAt) throw refuse('This order has a different expiry than the one shown.')
      const x = before(c.i, 2)
      const p = before(c.i, 1)
      if (x === undefined || x.type !== algosdk.TransactionType.axfer || x.assetTransfer!.receiver.toString() !== app) throw refuse('The tokens of this order are missing or go elsewhere.')
      if (x.assetTransfer!.amount !== intent.tokensIn) throw refuse('This order sells a different amount than you typed.')
      if (p === undefined || p.type !== algosdk.TransactionType.pay) throw refuse('The deposit for this order is missing.')
      if (p.payment!.amount !== PLACE_COST) throw refuse(`The deposit of this order is ${Number(p.payment!.amount) / 1e6} ALGO, not the ${Number(PLACE_COST) / 1e6} ALGO an order takes.`)
      if (pays.length !== 1 + opted || axfers.length !== 1) throw refuse('This group moves more than one order takes.')
      againstChain('sell', intent.tokensIn, intent.minOut, intent.decimals)
      return
    }
    case 'cancelOrder': {
      if (calls.length !== 1 || !eq(args(calls[0]!)[0], ORDERS_SELECTOR.cancel)) throw refuse('This is not the cancel you asked for.')
      if (argU64(args(calls[0]!)[1]) !== intent.orderId) throw refuse('This cancel is for another order.')
      if (pays.length !== 0) throw refuse('A cancel should not pay anything.')
      // at most the account's own opt-in to the token coming back (it may have left the token since)
      if (axfers.length !== optIns.length || optIns.length > 1) throw refuse('A cancel does not send tokens out of your wallet.')
      return
    }
  }
}
