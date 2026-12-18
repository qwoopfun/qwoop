/**
 * The checks every group the API builds goes through before the wallet sees it (lib/useTx.ts loads
 * this module with the first trade, so algosdk and the guards stay off pages that only show tokens).
 */
import * as C from '@qwoop/curve'
import { type PactPool, type ThesisKind, bestSplit, pactLeg, pactSwapOut, thesisNote, tinymanLeg } from '@qwoop/market'
import algosdk from 'algosdk'
import { NETWORK } from './api'
import { type ChainPool, ChainUnreadable, GENESIS, readAssetDecimals, readAssetLabels, readCurve, readLockBox, readPactPool, readPool, readPoolOrNull, readRound, tradeState } from './chain'
import { GroupRefused, type Intent, KNOWN_APPS, type SplitLegs, checkGroup, minOutFloor, tinymanPool } from './guard'
import { rewardsAppsOf } from './apps'
import { LOCKER_APP, isLockerMethod } from './locker'
import { type LockerGuardOpts, checkLockerGroup, lockerIntent } from './lockerGuard'
import { isOrdersMethod } from './orders'
import { type OrdersMarket, checkOrdersGroup, ordersIntent, readOrdersMarket } from './ordersGuard'
import { tinymanOut } from './market'
import { qwoopAssetKnown, qwoopDepositRefused } from './reserved'

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const utf8 = (s: string) => new TextEncoder().encode(s)

/**
 * The least ALGO a Terminal pool must hold, read on chain, for the browser to sign a trade on it
 * (50 ALGO; apps/api/src/routes/tx.ts uses the same constant). Anyone can make a pool: a near-empty
 * one, priced as its maker likes, would take the ALGO of a trade sent through it.
 */
export const MIN_POOL_ALGO_MICRO = 50_000_000n
/**
 * The most a Terminal trade may move its pool's price, in bps (50%; the same constant in the API):
 * impact = 1 - out / (amount in x the pool's price before the trade, fees left out of that price).
 * A bigger trade is refused here. Only a backstop against near-empty pools: a large but honest trade
 * on a small pool (100 ALGO into 300, ~25%) still goes; the floor above and the venue rule below
 * are the main defences.
 */
export const MAX_PRICE_IMPACT_BPS = 5_000n
/** The route the group takes must pay at least this share of the best route the browser finds (99.5%), all read on chain. */
const VENUE_KEEP_BPS = 9_950n

/** What a Terminal trade gets on one pool, read on chain: the output, its price impact and the pool's ALGO. */
export interface VenueQuote {
  out: bigint
  impactBps: bigint
  reserveAlgo: bigint
}

/** impact = 1 - out / (amountIn x rOut / rIn), in bps (10000 when nothing comes out). */
export function impactBps(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, out: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || out <= 0n) return 10_000n
  const ideal = amountIn * reserveOut
  const got = out * reserveIn
  return got >= ideal ? 0n : ((ideal - got) * 10_000n) / ideal
}

/** A trade of `amountIn` (what reaches the pool: ALGO on a buy, tokens on a sell) on a Tinyman v2 pool. */
export function tinymanQuote(p: ChainPool, buy: boolean, amountIn: bigint): VenueQuote {
  const [rIn, rOut] = buy ? [p.reserveAlgo, p.reserveAsset] : [p.reserveAsset, p.reserveAlgo]
  const out = tinymanOut(amountIn, rIn, rOut, p.feeBps)
  return { out, impactBps: impactBps(amountIn, rIn, rOut, out), reserveAlgo: p.reserveAlgo }
}

/** The same on a Pact pool. */
export function pactQuote(p: PactPool, buy: boolean, amountIn: bigint): VenueQuote {
  const [rIn, rOut] = buy ? [p.reserveAlgo, p.reserveAsset] : [p.reserveAsset, p.reserveAlgo]
  const out = pactSwapOut(p, buy, amountIn)
  return { out, impactBps: impactBps(amountIn, rIn, rOut, out), reserveAlgo: p.reserveAlgo }
}

/**
 * Why a Terminal trade must not take the route the API chose, or null. `route`: the pool the group
 * calls, or each leg of a split trade (routing v2: the token's Tinyman v2 pool and its Pact pool), each
 * deep enough (MIN_POOL_ALGO_MICRO) and not moved past MAX_PRICE_IMPACT_BPS on its own; `best`: the
 * most the browser's own quote gets for the same input (the token's other pool, or bestRouteOut: the
 * best single pool and the best split), null when there is nothing to compare with. The route as a
 * whole must pay at least 99.5% of it. All from the chain, none from the API.
 */
export function venueProblem(route: VenueQuote | readonly VenueQuote[], best: VenueQuote | bigint | null): string | null {
  const legs: readonly VenueQuote[] = Array.isArray(route) ? route : [route as VenueQuote]
  if (legs.length === 0) return 'This trade goes through no pool. Nothing was sent.'
  for (const leg of legs) {
    if (leg.reserveAlgo < MIN_POOL_ALGO_MICRO) return `This pool holds less than ${Number(MIN_POOL_ALGO_MICRO) / 1e6} ALGO, too little to trade on safely. Nothing was sent.`
    if (leg.impactBps > MAX_PRICE_IMPACT_BPS) return `This trade would move the pool's price by more than ${Number(MAX_PRICE_IMPACT_BPS) / 100}%. Nothing was sent; try a smaller amount.`
  }
  const out = legs.reduce((s, l) => s + l.out, 0n)
  const bestOut = best === null ? null : typeof best === 'bigint' ? best : best.out
  if (bestOut !== null && out * 10_000n < bestOut * VENUE_KEEP_BPS) {
    return legs.length > 1 ? "This trade's split across the token's pools pays less than the best route. Nothing was sent; refresh and try again." : "This trade goes through a pool that pays less than the token's other pool. Nothing was sent; refresh and try again."
  }
  return null
}

/**
 * The most the browser's own quote gets for `amountIn` (what reaches the pools) on the token's Tinyman
 * v2 pool and a Pact pool: the better pool alone, or the best split between the two (packages/market
 * bestSplit with no threshold and no least leg, so never less than what the API may have chosen). A
 * Tinyman pool under MIN_POOL_ALGO_MICRO is never split into: it only counts alone.
 */
export function bestRouteOut(tm: ChainPool, pact: PactPool, buy: boolean, amountIn: bigint): bigint {
  const a = tinymanQuote(tm, buy, amountIn).out
  const b = pactQuote(pact, buy, amountIn).out
  let best = a > b ? a : b
  if (tm.reserveAlgo >= MIN_POOL_ALGO_MICRO && pact.reserveAlgo >= MIN_POOL_ALGO_MICRO) {
    const s = bestSplit(tinymanLeg(tm, buy), pactLeg(pact, buy), amountIn, { minGainBps: 0n, minLegIn: 0n })
    if (s !== null && s.out > best) best = s.out
  }
  return best
}

/**
 * What a split group puts into each pool (routing v2): the user's transaction right before the
 * Tinyman swap and the one right before the Pact swap (lib/guard.ts checks again that they are the
 * user's own deposits into those pools, of exactly these amounts). Null when the group is no split.
 */
export function splitInputs(group: readonly Uint8Array[], tinyman: bigint, pactApp: bigint): { tinymanIn: bigint; pactIn: bigint } | null {
  const txns = group.map((b) => algosdk.decodeUnsignedTransaction(b))
  const at = (app: bigint) => txns.filter((t) => t.type === algosdk.TransactionType.appl && t.applicationCall?.appIndex === app).map((t) => txns.indexOf(t))
  const tCalls = at(tinyman)
  const pCalls = at(pactApp)
  if (tCalls.length === 0 || pCalls.length === 0) return null
  if (tCalls.length !== 1 || pCalls.length !== 1) throw new GroupRefused("This trade should be one swap on Tinyman and one on Pact, on the token's own pools. Nothing was sent.")
  const amount = (i: number): bigint => {
    const t = txns[i - 1]
    if (t?.payment !== undefined) return t.payment.amount
    if (t?.assetTransfer !== undefined) return t.assetTransfer.amount
    throw new GroupRefused('The input of a swap in this trade is not right before it. Nothing was sent.')
  }
  return { tinymanIn: amount(tCalls[0]!), pactIn: amount(pCalls[0]!) }
}

/**
 * Why a Terminal trade on a Pact pool must not be signed when the chain gives nothing to compare
 * that pool with (the token has no Tinyman v2 pool of at least MIN_POOL_ALGO_MICRO), or null. Anyone
 * can open Pact pools of a token, and the browser cannot list them on chain, so the pool is held to
 * what the trade form showed the user before the press (`expectOut`, sent in the button's own
 * request): what the chain says this pool pays now (`netOut`: tokens on a buy, ALGO after the 1%
 * fee on a sell) must be within the user's slippage of it. No price shown: refused.
 */
export function shownPriceProblem(netOut: bigint, expectOut: bigint | undefined, slippageBps: number): string | null {
  if (expectOut === undefined || expectOut <= 0n) return 'This trade goes through a pool the site cannot compare with another one, and the page sent no price to hold it to. Nothing was sent; refresh and try again.'
  const slip = BigInt(Math.min(Math.max(Math.trunc(slippageBps), 0), 5_000))
  if (netOut * 10_000n < expectOut * (10_000n - slip)) return 'This trade would pay less than the price shown, beyond your slippage. Nothing was sent; refresh and try again.'
  return null
}

/**
 * Refuses (GroupRefused) a group the user should not sign: a locker group against what the locker
 * button asked (lib/lockerGuard.ts), a limit order's against what the order form asked
 * (lib/ordersGuard.ts), any other against what the user asked for and the price the
 * browser reads from the chain itself (lib/guard.ts, lib/chain.ts).
 */
export async function checkBuilt(method: string, req: Record<string, unknown>, group: Uint8Array[], signIndexes: number[], me: string, assetId: bigint | undefined): Promise<void> {
  const gh = GENESIS[NETWORK]
  const genesis = gh ? { genesisHash: gh } : {}
  if (isLockerMethod(method)) {
    const intent = lockerIntent(method, req)
    // a lock's amount is typed in whole tokens: the decimals it was worked out with are checked against the chain
    let assetDecimals: number | null = null
    if (intent.kind === 'lock' && NETWORK !== 'localnet') assetDecimals = await readAssetDecimals(NETWORK, intent.asset).catch(chainOrRefuse)
    // an extension: the lock's own box, read from the chain (the API's lock id alone is not trusted)
    let lockOnChain: LockerGuardOpts['lockOnChain'] = null
    if (intent.kind === 'extendLock' && NETWORK !== 'localnet' && LOCKER_APP !== null) {
      lockOnChain = (await readLockBox(NETWORK, LOCKER_APP, intent.lockId).catch(lockOrRefuse)) ?? 'missing'
    }
    const round = await currentRound()
    return checkLockerGroup(group, signIndexes, me, intent, { ...genesis, assetDecimals, lockOnChain, ...(round !== undefined ? { round } : {}) })
  }
  if (isOrdersMethod(method)) {
    const intent = ordersIntent(method, req)
    // a placed order: the token's decimals and its pool, read here from the chain (none on LocalNet)
    let market: OrdersMarket | null = null
    if (intent.kind !== 'cancelOrder' && NETWORK !== 'localnet') market = await readOrdersMarket(NETWORK, intent.asset).catch(chainOrRefuse)
    const round = await currentRound()
    return checkOrdersGroup(group, signIndexes, me, intent, { ...genesis, market, ...(round !== undefined ? { round } : {}) })
  }
  // the round the group's validity window is checked against, read here (LocalNet has no public node)
  const [pact, round] = await Promise.all([pactPoolInGroup(method, group, assetId), currentRound()])
  const intent = await intentFor(method, req, assetId, group, pact)
  checkGroup(group, signIndexes, me, undefined, NETWORK !== 'localnet', assetId, { intent, ...genesis, ...(pact !== null ? { pactPool: pact.app } : {}), ...(round !== undefined ? { round } : {}) })
}

/**
 * The round a group's validity window is checked against (lib/guard.ts checkValidity), read from a
 * public node, never the API; undefined on LocalNet, which has none.
 */
function currentRound(): Promise<bigint | undefined> {
  if (NETWORK === 'localnet') return Promise.resolve(undefined)
  return twice(() => readRound(NETWORK)).catch((e) => {
    throw e instanceof ChainUnreadable ? new GroupRefused('The current round could not be read from the chain to check this. Nothing was sent; try again in a moment.') : e
  })
}

/**
 * One more try after a short wait: a public node that rate-limits or lags a round for a moment must
 * not cost a deposit in a ~28 s Window.
 */
async function twice<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (e) {
    if (!(e instanceof ChainUnreadable)) throw e
    await new Promise((r) => setTimeout(r, 500))
    return read()
  }
}

/**
 * The Pact pool a Terminal trade calls, checked on chain to be Pact's own pool of the chosen token,
 * or null when the group calls none. Only a marketBuy/marketSell on a mainnet build may call one: the
 * app is the one app call that is no Qwoop or Tinyman contract (the guard refuses any other).
 */
async function pactPoolInGroup(method: string, group: Uint8Array[], assetId: bigint | undefined): Promise<PactPool | null> {
  if ((method !== 'marketBuy' && method !== 'marketSell') || KNOWN_APPS.pact == null || assetId === undefined) return null
  const known = new Set([...KNOWN_APPS.factories, ...rewardsAppsOf(KNOWN_APPS), KNOWN_APPS.tinyman].filter((a): a is bigint => a !== null))
  const others = new Set<bigint>()
  for (const b of group) {
    const t = algosdk.decodeUnsignedTransaction(b)
    if (t.type === algosdk.TransactionType.appl && t.applicationCall !== undefined && !known.has(t.applicationCall.appIndex)) others.add(t.applicationCall.appIndex)
  }
  if (others.size !== 1) return null
  return readPactPool(NETWORK, [...others][0]!, assetId).catch((e) => {
    throw e instanceof ChainUnreadable ? unreadable() : e
  })
}

const big = (v: unknown, what: string): bigint => {
  if (typeof v === 'bigint') return v
  if ((typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return BigInt(v)
  throw new GroupRefused(`The site could not read the ${what} of this trade. Nothing was sent.`)
}
const unreadable = () => new GroupRefused('The price could not be read from the chain to check this trade. Nothing was sent; try again in a moment.')
const lockOrRefuse = (e: unknown): never => {
  throw e instanceof ChainUnreadable ? new GroupRefused('The lock could not be read from the chain to check this. Nothing was sent; try again in a moment.') : e
}

const chainOrRefuse = (e: unknown): never => {
  throw e instanceof ChainUnreadable ? new GroupRefused('The token could not be read from the chain to check this. Nothing was sent; try again in a moment.') : e
}

/**
 * What the user asked for, from the button's own request (never from the API's answer), with the
 * minimum output floor worked out here from the chain. A pool trade reads the pool's reserves, a
 * curve trade reads the launch's curve box (which also proves the launch is the token on screen).
 * On LocalNet there is no public node: the floor is 1 there.
 */
export async function intentFor(method: string, body: Record<string, unknown>, assetId: bigint | undefined, group: Uint8Array[], pact: PactPool | null = null): Promise<Intent> {
  const slip = typeof body.slippageBps === 'number' ? body.slippageBps : 100
  if (!Number.isFinite(slip)) throw new GroupRefused('The site could not read the slippage of this trade. Nothing was sent.')
  const chain = NETWORK !== 'localnet'
  const launch = () => ({ factory: big(body.factoryAppId, 'factory'), launchId: big(body.launchId, 'launch') })
  // the thesis the user typed, as the API writes it in the main call's note (none when blank)
  const thesis = (kind: ThesisKind): Uint8Array | undefined => (typeof body.thesis === 'string' && body.thesis.trim() !== '' ? thesisNote(kind, body.thesis) : undefined)
  const withNote = (n: Uint8Array | undefined) => (n !== undefined ? { note: n } : {})
  /**
   * A floor from a pool estimate: an estimate of 0 (an empty pool) would give a floor of 1, which a
   * pool filled after signing could meet at any price; refused instead.
   */
  const poolFloor = (est: bigint) => {
    if (est <= 0n) throw new GroupRefused('This pool holds too little to price this trade. Nothing was sent.')
    return minOutFloor(est, slip)
  }
  /**
   * `note`: the swap call's note, as the API writes it: a Terminal trade's fixed "qwoop/terminal", a
   * graduated launch's thesis or else "qwoop/swap".
   */
  const pool = async (side: 'buy' | 'sell', amountIn: bigint, terminal = false, note?: Uint8Array): Promise<Intent> => {
    if (assetId === undefined || KNOWN_APPS.tinyman === null) throw new GroupRefused('The site does not know which token this trade is for. Nothing was sent.')
    let floor = 1n
    // a sell's gross ALGO out as priced here from the chain: the Terminal fee is capped on it (lib/guard.ts sellFeeBase)
    let outEstimate: bigint | undefined
    if (chain && terminal) {
      // a Terminal trade (any token, any pool someone made): the venue must be deep enough, not move the price
      // too far, and pay as much as the token's other venue; the floor comes from the pool checked here.
      // A buy pays the Terminal fee (at most 1%) out of the ALGO given; a sell's swap minimum is the gross ALGO out
      const toPool = side === 'buy' ? amountIn - amountIn / 100n : amountIn
      const tm = await readPoolOrNull(NETWORK, KNOWN_APPS.tinyman, tinymanPool(KNOWN_APPS.tinyman, assetId), assetId).catch((e) => {
        throw e instanceof ChainUnreadable ? unreadable() : e
      })
      // routing v2: a group that calls both the token's Tinyman pool and its Pact pool is one trade in two legs
      const legs = pact !== null ? splitInputs(group, KNOWN_APPS.tinyman, pact.app) : null
      if (legs !== null) {
        if (tm === null || pact === null) throw new GroupRefused('This token has no Tinyman pool to trade on. Nothing was sent.')
        const buy = side === 'buy'
        const tq = tinymanQuote(tm, buy, legs.tinymanIn)
        const pq = pactQuote(pact, buy, legs.pactIn)
        // the whole route against the best this browser finds for the same input: either pool alone, or the best split
        const problem = venueProblem([tq, pq], bestRouteOut(tm, pact, buy, legs.tinymanIn + legs.pactIn))
        if (problem !== null) throw new GroupRefused(problem)
        const split: SplitLegs = { tinyman: { amountIn: legs.tinymanIn, minOutFloor: poolFloor(tq.out) }, pact: { amountIn: legs.pactIn, minOutFloor: poolFloor(pq.out) } }
        const floorSum = split.tinyman.minOutFloor + split.pact.minOutFloor
        if (side === 'buy') return { kind: 'poolBuy', algoIn: amountIn, minOutFloor: floorSum, note: utf8('qwoop/terminal'), split }
        return { kind: 'poolSell', tokensIn: amountIn, minOutFloor: floorSum, note: utf8('qwoop/terminal'), slippageBps: slip, outEstimate: tq.out + pq.out, split }
      }
      const tmQuote = tm !== null ? tinymanQuote(tm, side === 'buy', toPool) : null
      const chosen = pact !== null ? pactQuote(pact, side === 'buy', toPool) : tmQuote
      if (chosen === null) throw new GroupRefused('This token has no Tinyman pool to trade on. Nothing was sent.')
      // a Pact pool is held to the best route this browser finds: the Tinyman pool alone, or a split of the two
      const problem = venueProblem(chosen, pact !== null && tm !== null ? bestRouteOut(tm, pact, side === 'buy', toPool) : null)
      if (problem !== null) throw new GroupRefused(problem)
      // a Pact pool is held to the canonical Tinyman pool above only when that pool is deep enough to
      // price the token; without one, to the price the user was shown
      if (pact !== null && (tmQuote === null || tmQuote.reserveAlgo < MIN_POOL_ALGO_MICRO)) {
        const net = side === 'buy' ? chosen.out : chosen.out - chosen.out / 100n
        const shown = shownPriceProblem(net, body.expectOut === undefined ? undefined : big(body.expectOut, 'price shown'), slip)
        if (shown !== null) throw new GroupRefused(shown)
      }
      floor = poolFloor(chosen.out)
      outEstimate = chosen.out
    } else if (chain && pact !== null) {
      // a Pact pool, read fresh from the chain by pactPoolInGroup; same fee rules as below
      const est = side === 'buy' ? pactSwapOut(pact, true, amountIn - amountIn / 100n) : pactSwapOut(pact, false, amountIn)
      floor = poolFloor(est)
      outEstimate = est
    } else if (chain) {
      const p = await readPool(NETWORK, KNOWN_APPS.tinyman, tinymanPool(KNOWN_APPS.tinyman, assetId), assetId).catch((e) => {
        throw e instanceof ChainUnreadable ? unreadable() : e
      })
      // a buy pays the Terminal fee (at most 1%) out of the ALGO given; the swap's minimum is in tokens.
      // a sell's swap minimum is the gross ALGO out, before the fee. A graduated launch's pool is
      // under the Terminal's floor and price-impact cap too (the API refuses the same)
      const q = tinymanQuote(p, side === 'buy', side === 'buy' ? amountIn - amountIn / 100n : amountIn)
      const problem = venueProblem(q, null)
      if (problem !== null) throw new GroupRefused(problem)
      floor = poolFloor(q.out)
      outEstimate = q.out
    }
    const swapNote = terminal ? utf8('qwoop/terminal') : (note ?? utf8('qwoop/swap'))
    if (side === 'buy') return { kind: 'poolBuy', algoIn: amountIn, minOutFloor: floor, note: swapNote }
    return { kind: 'poolSell', tokensIn: amountIn, minOutFloor: floor, note: swapNote, slippageBps: slip, ...(outEstimate !== undefined ? { outEstimate } : {}) }
  }
  // a Qwoop launch that graduated trades on its Tinyman pool, through the same buy/sell buttons
  const callsTinyman = () => {
    const tm = KNOWN_APPS.tinyman
    if (tm === null) return false
    return group.some((b) => {
      try {
        const t = algosdk.decodeUnsignedTransaction(b)
        return t.type === algosdk.TransactionType.appl && t.applicationCall?.appIndex === tm
      } catch {
        return false
      }
    })
  }
  // The floor of a curve trade. A trade the curve math refuses (curve complete, too small, above a
  // cap) is refused here too, never signed with a floor of 1: the API simulates every group before it
  // answers, so it only builds such a trade when the chain it saw differs from the one read here (it
  // moved, or a compromised API brought it back after the signature to fill a minimum of 1).
  const curveFloor = (quote: () => bigint): bigint => {
    try {
      return quote()
    } catch (e) {
      if (e instanceof C.CurveError && e.code !== 'INVALID_STATE' && e.code !== 'INVALID_PARAMS') throw new GroupRefused('This trade does not fit the launch as the chain shows it now. Nothing was sent; refresh and try again.')
      throw new GroupRefused('This launch could not be priced from the chain, so the trade was not signed. Nothing was sent.')
    }
  }
  const curve = async (k: { factory: bigint; launchId: bigint }) => {
    if (!chain) return null
    const c = await twice(() => readCurve(NETWORK, k.factory, k.launchId)).catch((e) => {
      throw e instanceof ChainUnreadable ? unreadable() : e
    })
    if (assetId !== undefined && c.asset !== assetId) throw new GroupRefused('This launch is for another token than the one on screen. Nothing was sent.')
    return c
  }
  switch (method) {
    case 'deposit': {
      const k = launch()
      // the curve box proves the launch is the token on screen (the route's asset), like a buy or a sell
      const c = await curve(k)
      if (c !== null && !qwoopAssetKnown()) {
        // until the $QWOOP id is set, a launch whose ticker reads as QWOOP takes deposits only if the team made it;
        // its ticker and name are read from the ASA itself, not from the API
        const labels = await twice(() => readAssetLabels(NETWORK, c.asset)).catch((e) => {
          throw e instanceof ChainUnreadable ? unreadable() : e
        })
        if (qwoopDepositRefused(labels.unitName, labels.name, { creator: c.creator, factoryAppId: k.factory.toString() })) {
          throw new GroupRefused('This is not the official $QWOOP launch. Nothing was sent.')
        }
      }
      return { kind: 'deposit', ...k, amount: big(body.amount, 'amount'), ...withNote(thesis('window')) }
    }
    case 'buy': {
      const k = launch()
      const algoIn = big(body.algoIn, 'amount')
      const c = await curve(k)
      if (c?.graduated || (c === null && callsTinyman())) return pool('buy', algoIn, false, thesis('buy'))
      let floor = 1n
      if (c !== null) floor = curveFloor(() => minOutFloor(C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState(c), algoIn).tokensOut, slip))
      return { kind: 'curveBuy', ...k, algoIn, minOutFloor: floor, ...withNote(thesis('buy')) }
    }
    case 'sell': {
      const k = launch()
      const tokensIn = big(body.tokensIn, 'amount')
      const c = await curve(k)
      if (c?.graduated || (c === null && callsTinyman())) return pool('sell', tokensIn, false, thesis('exit'))
      let floor = 1n
      if (c !== null) floor = curveFloor(() => minOutFloor(C.quoteSell(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState(c), tokensIn, { exitOpen: c.completed }).algoOut, slip))
      return { kind: 'curveSell', ...k, tokensIn, minOutFloor: floor, ...withNote(thesis('exit')) }
    }
    case 'claimTokens': {
      // it may opt in to the token, so the token must be known, and be the launch's own (its curve box)
      if (assetId === undefined) throw new GroupRefused('The site does not know which token this claim is for. Nothing was sent.')
      const k = launch()
      await curve(k)
      return { kind: 'claimTokens', ...k }
    }
    case 'claimWindow':
    case 'claimCreatorFees':
      return { kind: method, ...launch() }
    case 'launch': {
      // what the launch form sent, read the way the API reads it (apps/api/src/routes/tx.ts): name and
      // ticker trimmed, the URL as it is, the hash base64, the About in the shared thesis note
      const text = (v: unknown, what: string): string => {
        if (typeof v !== 'string') throw new GroupRefused(`The site could not read the ${what} of this launch. Nothing was sent.`)
        return v
      }
      let metadataHash: Uint8Array
      try {
        metadataHash = b64(text(body.metadataHash, 'image hash'))
      } catch (e) {
        if (e instanceof GroupRefused) throw e
        throw new GroupRefused('The site could not read the image hash of this launch. Nothing was sent.')
      }
      if (metadataHash.length !== 32) throw new GroupRefused('The site could not read the image hash of this launch. Nothing was sent.')
      const about = thesis('launch')
      return {
        kind: 'launch',
        creatorBuy: body.creatorBuy === undefined ? 0n : big(body.creatorBuy, 'first buy'),
        name: text(body.name, 'name').trim(),
        unitName: text(body.unitName, 'ticker').trim(),
        url: text(body.url, 'image link'),
        metadataHash,
        ...withNote(about),
      }
    }
    case 'claimRewards':
      return { kind: 'claimRewards' }
    case 'marketBuy':
      return pool('buy', big(body.algoIn, 'amount'), true)
    case 'marketSell':
      return pool('sell', big(body.tokensIn, 'amount'), true)
    default:
      throw new GroupRefused(`The site does not know what "${method}" should do, so it will not sign it. Nothing was sent.`)
  }
}
