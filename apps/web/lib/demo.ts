/**
 * Demo data until the indexer runs (C6): a few launches simulated on the real curve
 * (@qwoop/curve), written out as the exact events QwoopFactory emits (@qwoop/market).
 * Everything the pages show is derived from these events with the same code the indexer
 * will use, so swapping the source later changes no page.
 *
 * Deterministic: the same seed gives the same history, and times are relative to DEMO_NOW.
 */

import * as C from '@qwoop/curve'
import { type FactoryEvent, encodeAddress } from '@qwoop/market'

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const ALGO = 1_000_000n
const ROUND_SECONDS = 2.8

/** The demo's "now": 3 Dec 2026, 18:00 UTC. Ages on the pages are measured from here. */
export const DEMO_NOW = Date.UTC(2026, 11, 3, 18, 0, 0) / 1000

export interface TimedEvent {
  /** Unix seconds (block timestamp). */
  readonly time: number
  readonly round: bigint
  readonly event: FactoryEvent
}

export interface DemoToken {
  readonly asset: bigint
  readonly name: string
  readonly ticker: string
  readonly about: string
  /** Two colours for the generated avatar. */
  readonly hue: readonly [number, number]
  readonly creator: string
  readonly launchTime: number
  readonly launchRound: bigint
  readonly events: readonly TimedEvent[]
  /** Who first funded each wallet (what the indexer reads from the chain), for the bundle signal. */
  readonly fundedBy: ReadonlyMap<string, string>
  /** Launches by this creator in the 24 hours before DEMO_NOW, this one included. */
  readonly creatorLaunches24h: number
}

// ---------------------------------------------------------------- deterministic randomness

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function addressFrom(rand: () => number): string {
  const pk = new Uint8Array(32)
  for (let i = 0; i < 32; i++) pk[i] = Math.floor(rand() * 256)
  return encodeAddress(pk)
}

/** microAlgo between lo and hi ALGO, skewed towards small amounts like real flow. */
function algoAmount(rand: () => number, lo: number, hi: number): bigint {
  const u = rand() ** 2.2
  return BigInt(Math.round((lo + (hi - lo) * u) * 1e6))
}

// ---------------------------------------------------------------- one launch

interface Script {
  readonly asset: number
  readonly name: string
  readonly ticker: string
  readonly about: string
  readonly hue: readonly [number, number]
  readonly seed: number
  /** Minutes before DEMO_NOW. */
  readonly launchedMinutesAgo: number
  readonly depositors: number
  /** Largest deposit as a share of the wallet cap (0..1). */
  readonly depositScale: number
  readonly trades: number
  /** Chance a trade is a buy. */
  readonly buyBias: number
  readonly maxBuyAlgo: number
  /** Wallets that share one funder with the creator (a bundle). */
  readonly bundled: number
  readonly creatorLaunches24h: number
}

function simulate(s: Script): DemoToken {
  const rand = mulberry32(s.seed)
  const asset = BigInt(s.asset)
  const creator = addressFrom(rand)
  const launchTime = Math.round(DEMO_NOW - s.launchedMinutesAgo * 60)
  const launchRound = 56_000_000n + BigInt(Math.round(launchTime / ROUND_SECONDS)) - 638_000_000n
  const cap = C.windowWalletCap(P, F)
  const events: TimedEvent[] = []
  const fundedBy = new Map<string, string>()
  let round = launchRound
  const at = (r: bigint) => launchTime + Number(r - launchRound) * ROUND_SECONDS
  const push = (event: FactoryEvent) => events.push({ time: at(round), round, event })

  // funders: one shared funder for the creator and the bundled wallets, the rest each their own
  const bundleFunder = addressFrom(rand)
  fundedBy.set(creator, bundleFunder)

  // ---- launch: the creator's first buy runs inside the launch transaction, on the fresh curve,
  // before the Window, from the start price (capped like a Window wallet); its tokens stay locked
  const creatorBuy = (cap * BigInt(Math.round(s.depositScale * 600))) / 1000n + ALGO
  push({ name: 'Launched', launchId: BigInt(s.seed), asset, creator, creatorBuy, round })
  const first = C.quoteCreatorBuy(P, F, creatorBuy)
  let state = first.next
  push({
    name: 'CreatorBought',
    asset,
    creator,
    algo: first.algoSpent,
    tokens: first.tokensOut,
    feeCreator: first.fee.creator,
    feePlatform: first.fee.platform,
    feeLiquidity: first.fee.liquidity,
    realAlgo: state.realAlgo,
    tokenReserve: state.tokenReserve,
  })
  const deposits = new Map<string, bigint>()
  let windowTotal = 0n

  // ---- the Window: 10 rounds of deposits, no deposit buys yet
  const isOpen = C.isWindowOpen(launchRound, BigInt(Math.floor((DEMO_NOW - launchTime) / ROUND_SECONDS)) + launchRound)
  const depositRounds = isOpen ? Math.max(1, Math.floor((DEMO_NOW - launchTime) / ROUND_SECONDS)) : 10
  for (let i = 0; i < s.depositors; i++) {
    round = launchRound + BigInt(Math.min(depositRounds - 1, Math.floor(rand() * depositRounds)))
    const wallet = addressFrom(rand)
    fundedBy.set(wallet, i < s.bundled ? bundleFunder : addressFrom(rand))
    let amount = algoAmount(rand, 0.5, Number(cap) / 1e6 * s.depositScale)
    if (amount < C.MIN_WINDOW_DEPOSIT) amount = C.MIN_WINDOW_DEPOSIT
    if (amount > cap) amount = cap
    deposits.set(wallet, amount)
    windowTotal += amount
    events.push({ time: at(round), round, event: { name: 'Deposited', asset, depositor: wallet, amount, walletTotal: amount, windowTotal } })
  }
  events.sort((a, b) => (a.round === b.round ? 0 : a.round < b.round ? -1 : 1))
  if (isOpen) {
    return { asset, name: s.name, ticker: s.ticker, about: s.about, hue: s.hue, creator, launchTime, launchRound, events, fundedBy, creatorLaunches24h: s.creatorLaunches24h }
  }

  // ---- the window closes: one buy on the curve the creator's first buy left, every depositor gets the same price
  round = launchRound + C.WINDOW_ROUNDS
  const settle = C.settleWindow(P, F, state, windowTotal)
  state = settle.next
  push({
    name: 'WindowSettled',
    asset,
    deposits: windowTotal,
    algoSpent: settle.algoSpent,
    tokens: settle.tokensOut,
    refund: settle.refund,
    feeCreator: settle.fee.creator,
    feePlatform: settle.fee.platform,
    feeLiquidity: settle.fee.liquidity,
    realAlgo: state.realAlgo,
    tokenReserve: state.tokenReserve,
  })
  const free = new Map<string, bigint>()
  for (const [holder, deposit] of deposits) {
    // the creator does not deposit (the first buy is at launch), so no Window share is locked
    const share = C.windowShare(settle, windowTotal, deposit)
    push({ name: 'WindowClaimed', asset, holder, deposit, tokens: share.tokens, refund: share.refund, locked: false })
    if (share.tokens > 0n) free.set(holder, share.tokens)
  }

  // ---- trading on the curve
  let completed = false
  const traders = [...free.keys()]
  const span = Math.max(60, DEMO_NOW - launchTime - 30)
  const times = Array.from({ length: s.trades }, () => rand() ** 1.6 * span).sort((a, b) => a - b)
  for (const dt of times) {
    if (completed) break
    round = launchRound + C.WINDOW_ROUNDS + 1n + BigInt(Math.floor(dt / ROUND_SECONDS))
    const sellers = [...free.entries()].filter(([, b]) => b > 0n)
    const buy = sellers.length === 0 || rand() < s.buyBias
    if (buy) {
      const reuse = traders.length > 0 && rand() < 0.35
      const trader = reuse ? (traders[Math.floor(rand() * traders.length)] as string) : addressFrom(rand)
      if (!reuse) {
        traders.push(trader)
        fundedBy.set(trader, addressFrom(rand))
      }
      const q = C.quoteBuy(P, F, state, algoAmount(rand, 2, s.maxBuyAlgo))
      state = q.next
      free.set(trader, (free.get(trader) ?? 0n) + q.tokensOut)
      push({ name: 'Traded', asset, trader, isBuy: true, algo: q.algoSpent, tokens: q.tokensOut, feeCreator: q.fee.creator, feePlatform: q.fee.platform, feeLiquidity: q.fee.liquidity, realAlgo: state.realAlgo, tokenReserve: state.tokenReserve })
      if (q.completesCurve) {
        completed = true
        push({ name: 'CurveCompleted', asset, realAlgo: state.realAlgo, tokenReserve: state.tokenReserve, liquidityFund: 0n })
      }
    } else {
      const [trader, balance] = sellers[Math.floor(rand() * sellers.length)] as [string, bigint]
      const part = rand() < 0.4 ? balance : (balance * BigInt(10 + Math.floor(rand() * 80))) / 100n
      if (part <= 0n) continue
      let q: C.SellQuote
      try {
        q = C.quoteSell(P, F, state, part)
      } catch {
        continue
      }
      state = q.next
      free.set(trader, balance - part)
      push({ name: 'Traded', asset, trader, isBuy: false, algo: q.algoOut, tokens: part, feeCreator: q.fee.creator, feePlatform: q.fee.platform, feeLiquidity: q.fee.liquidity, realAlgo: state.realAlgo, tokenReserve: state.tokenReserve })
    }
  }

  return { asset, name: s.name, ticker: s.ticker, about: s.about, hue: s.hue, creator, launchTime, launchRound, events, fundedBy, creatorLaunches24h: s.creatorLaunches24h }
}

// ---------------------------------------------------------------- the demo launches

const SCRIPTS: readonly Script[] = [
  { asset: 3_310_204_001, name: 'Moon Cat', ticker: 'MCAT', about: 'A cat that only sleeps when the chart does.', hue: [28, 45], seed: 11, launchedMinutesAgo: 0.25, depositors: 9, depositScale: 0.5, trades: 0, buyBias: 1, maxBuyAlgo: 0, bundled: 0, creatorLaunches24h: 1 },
  { asset: 3_310_198_442, name: 'Quantum Frog', ticker: 'QFROG', about: 'Falcon keys, frog brain.', hue: [140, 170], seed: 23, launchedMinutesAgo: 47, depositors: 28, depositScale: 0.7, trades: 260, buyBias: 0.68, maxBuyAlgo: 900, bundled: 0, creatorLaunches24h: 1 },
  { asset: 3_310_187_109, name: 'Algo Pigeon', ticker: 'COO', about: 'Delivers blocks every 2.8 seconds.', hue: [210, 250], seed: 37, launchedMinutesAgo: 190, depositors: 16, depositScale: 0.45, trades: 180, buyBias: 0.58, maxBuyAlgo: 500, bundled: 1, creatorLaunches24h: 2 },
  { asset: 3_310_176_550, name: 'Gas Free Goblin', ticker: 'GOB', about: 'Never paid a gas fee in his life.', hue: [95, 130], seed: 41, launchedMinutesAgo: 320, depositors: 22, depositScale: 0.9, trades: 140, buyBias: 0.55, maxBuyAlgo: 700, bundled: 5, creatorLaunches24h: 4 },
  { asset: 3_310_160_018, name: 'Pera Panda', ticker: 'PNDA', about: 'Holds everything in one app.', hue: [300, 330], seed: 53, launchedMinutesAgo: 610, depositors: 40, depositScale: 0.85, trades: 420, buyBias: 0.74, maxBuyAlgo: 1500, bundled: 0, creatorLaunches24h: 1 },
  { asset: 3_310_151_377, name: 'Block Ten', ticker: 'TEN', about: 'Same price for every depositor. That is the joke.', hue: [0, 20], seed: 67, launchedMinutesAgo: 900, depositors: 6, depositScale: 0.2, trades: 70, buyBias: 0.45, maxBuyAlgo: 120, bundled: 0, creatorLaunches24h: 1 },
]

let cache: DemoToken[] | null = null

/** All demo launches, newest first. */
export function demoTokens(): readonly DemoToken[] {
  if (cache === null) cache = SCRIPTS.map(simulate).sort((a, b) => b.launchTime - a.launchTime)
  return cache
}

export function demoToken(asset: bigint): DemoToken | undefined {
  return demoTokens().find((t) => t.asset === asset)
}
