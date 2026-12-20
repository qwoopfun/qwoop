/**
 * Turns a token's factory events into what the pages show. Uses only @qwoop/curve and
 * @qwoop/market, the same code the indexer will run, so the numbers match the contract.
 * Output is plain JSON (no bigint), ready for client components.
 */

import * as C from '@qwoop/curve'
import { demoImage } from './image'
import { type Print, HolderBook, curvePrice, curvePrint, launchPrice, marketCapAlgo, safetyReport } from '@qwoop/market'
import { DEMO_NOW, type DemoToken } from './demo'
import type { TokenLinks } from './api'
import type { VestingTerms } from './vesting'

const P = C.DEFAULT_PARAMS

export type Stage = 'window' | 'curve' | 'graduated'

export interface TradeRow {
  /** A stable row key (live data: txid and event index); demo rows have none. */
  readonly id?: string
  readonly time: number
  readonly trader: string
  readonly side: 'buy' | 'sell' | 'window'
  /** ALGO, as a number for display only. */
  readonly algo: number
  /** whole tokens */
  readonly tokens: number
  readonly price: number
}

export interface HolderView {
  readonly address: string
  /** basis points of supply */
  readonly bps: number
  readonly tokens: number
  readonly tag: 'creator (locked)' | 'creator' | null
  /** Whole tokens of this holder in the Qwoop Locker, counted in `tokens` (a lock is still a holding). */
  readonly lockedTokens?: number
}

export interface SignalView {
  readonly code: 'bundle' | 'top10' | 'creator' | 'serialLauncher'
  readonly value: number
  readonly level: 'ok' | 'caution' | 'warning'
}

export interface TokenView {
  readonly asset: string
  readonly name: string
  readonly ticker: string
  readonly about: string
  readonly hue: readonly [number, number]
  readonly creator: string
  /** The QwoopFactory the launch is on (live data only: the demo has no factory). */
  readonly factoryAppId?: string
  /**
   * How the Window shares of this launch vest (qwoop-factory/2: 25% at the settlement, the rest over
   * 48 h), from the API; null or absent: no vesting (factory 1.1, the demo).
   */
  readonly windowVesting?: VestingTerms | null
  readonly launchTime: number
  readonly stage: Stage
  /** Seconds left in the Window (stage 'window'). */
  readonly windowSecondsLeft: number
  readonly windowDepositors: number
  /** ALGO deposited in the Window. */
  readonly windowAlgo: number
  /** Price every depositor paid, ALGO per token (0 while the Window is open). */
  readonly windowPrice: number
  readonly price: number
  readonly marketCap: number
  /** 0..100, integer, by ALGO raised. */
  readonly progress: number
  readonly holders: number
  readonly trades: number
  readonly volume24h: number
  /** ALGO traded in the last 5 minutes, hour and 6 hours. */
  readonly volumes: { readonly m5: number; readonly h1: number; readonly h6: number }
  /** Price change over 24 hours (or since launch), in percent. */
  readonly change24h: number
  /** ALGO the creator earned from fees. */
  readonly creatorEarned: number
  readonly prints: readonly { time: number; price: number; volume: number }[]
  readonly firstOpen: number
  readonly topHolders: readonly HolderView[]
  readonly recentTrades: readonly TradeRow[]
  /** The curve state after the last event, as decimal strings (for the buy quote). */
  readonly curve: { readonly realAlgo: string; readonly tokenReserve: string }
  readonly safety: { readonly score: number; readonly level: 'ok' | 'caution' | 'warning'; readonly signals: readonly SignalView[]; readonly bundleWallets: number }
  /** The IPFS CID of the token's image, when its URL is an IPFS link (demo tokens have none). */
  readonly imageCid?: string | null
  /** A local image (the demo tokens' art in /public/demo); live tokens use imageCid. */
  readonly image?: string
  /** The creator's website, X, Telegram and Discord (live data only). */
  readonly links?: TokenLinks | null
}

const algo = (micro: bigint) => Number(micro) / 1e6
const whole = (base: bigint) => Number(base) / 1e6
const bpsOf = (part: bigint) => Number((part * 10_000n) / P.supply)

export function tokenView(t: DemoToken): TokenView {
  const book = new HolderBook(t.asset)
  const vol = { m5: 0n, h1: 0n, h6: 0n }
  const addVolume = (time: number, micro: bigint) => {
    const age = DEMO_NOW - time
    if (age <= 300) vol.m5 += micro
    if (age <= 3_600) vol.h1 += micro
    if (age <= 21_600) vol.h6 += micro
  }
  const prints: Print[] = []
  const trades: TradeRow[] = []
  let realAlgo = 0n
  let tokenReserve = P.supply
  let windowAlgo = 0n
  let windowDepositors = 0
  let windowPrice = 0
  let creatorEarned = 0n
  let volume24h = 0n
  let tradeCount = 0
  let completed = false

  for (const { time, event: e } of t.events) {
    book.apply(e, P.supply)
    switch (e.name) {
      case 'CreatorBought': {
        // the creator's first buy, in the launch call before the Window: a buy on the curve from the
        // start price, whose tokens stay locked until graduation (HolderBook counts them as locked)
        realAlgo = e.realAlgo
        tokenReserve = e.tokenReserve
        creatorEarned += e.feeCreator
        tradeCount++
        const pr = curvePrint(e, time)
        prints.push(pr)
        if (time >= DEMO_NOW - 86_400) volume24h += e.algo
        addVolume(time, e.algo)
        trades.push({ time, trader: e.creator, side: 'buy', algo: algo(e.algo), tokens: whole(e.tokens), price: pr.price })
        break
      }
      case 'Deposited':
        windowAlgo = e.windowTotal
        if (e.walletTotal === e.amount) windowDepositors++
        break
      case 'WindowSettled': {
        realAlgo = e.realAlgo
        tokenReserve = e.tokenReserve
        creatorEarned += e.feeCreator
        windowPrice = Number(e.algoSpent) / Number(e.tokens)
        prints.push(curvePrint(e, time))
        if (time >= DEMO_NOW - 86_400) volume24h += e.algoSpent
        addVolume(time, e.algoSpent)
        break
      }
      case 'WindowClaimed':
        trades.push({ time, trader: e.holder, side: 'window', algo: algo(e.deposit - e.refund), tokens: whole(e.tokens), price: windowPrice })
        break
      case 'Traded': {
        realAlgo = e.realAlgo
        tokenReserve = e.tokenReserve
        creatorEarned += e.feeCreator
        tradeCount++
        const pr = curvePrint(e, time)
        prints.push(pr)
        if (time >= DEMO_NOW - 86_400) volume24h += e.algo
        addVolume(time, e.algo)
        trades.push({ time, trader: e.trader, side: e.isBuy ? 'buy' : 'sell', algo: algo(e.algo), tokens: whole(e.tokens), price: pr.price })
        break
      }
      case 'CurveCompleted':
        completed = true
        break
    }
  }

  const settled = book.settled
  const elapsedRounds = Math.floor((DEMO_NOW - t.launchTime) / 2.8)
  const stage: Stage = !settled ? 'window' : completed ? 'graduated' : 'curve'
  const state: C.CurveState = { realAlgo, tokenReserve }
  const price = curvePrice(realAlgo, tokenReserve)
  const dayAgo = [...prints].reverse().find((p) => p.time <= DEMO_NOW - 86_400)?.price ?? launchPrice()

  const report = safetyReport({
    supply: P.supply,
    balances: book.snapshot(),
    creator: t.creator,
    creatorLocked: book.creatorLocked,
    fundedBy: t.fundedBy,
    creatorLaunches24h: t.creatorLaunches24h,
  })

  const topHolders: HolderView[] = []
  if (book.creatorLocked > 0n) topHolders.push({ address: t.creator, bps: bpsOf(book.creatorLocked), tokens: whole(book.creatorLocked), tag: 'creator (locked)' })
  for (const h of book.top(20)) topHolders.push({ address: h.address, bps: bpsOf(h.balance), tokens: whole(h.balance), tag: h.address === t.creator ? 'creator' : null })
  topHolders.sort((a, b) => b.tokens - a.tokens)

  return {
    asset: t.asset.toString(),
    name: t.name,
    ticker: t.ticker,
    about: t.about,
    hue: t.hue,
    image: demoImage(t.ticker),
    creator: t.creator,
    launchTime: t.launchTime,
    stage,
    windowSecondsLeft: stage === 'window' ? Math.max(0, Math.round((Number(C.WINDOW_ROUNDS) - elapsedRounds) * 2.8)) : 0,
    windowDepositors,
    windowAlgo: algo(windowAlgo),
    windowPrice,
    // the curve's price, in the Window too: the creator's first buy at launch moves it before the Window
    price,
    marketCap: marketCapAlgo(price),
    progress: Number(C.progressBps(P, state) / 100n),
    holders: book.holderCount + (book.creatorLocked > 0n ? 1 : 0),
    trades: tradeCount,
    volume24h: algo(volume24h),
    volumes: { m5: algo(vol.m5), h1: algo(vol.h1), h6: algo(vol.h6) },
    change24h: (price / dayAgo - 1) * 100,
    creatorEarned: algo(creatorEarned),
    prints: prints.map((p) => ({ time: p.time, price: p.price, volume: algo(p.volume) })),
    firstOpen: launchPrice(),
    topHolders: topHolders.slice(0, 100),
    recentTrades: trades.reverse().slice(0, 60),
    curve: { realAlgo: realAlgo.toString(), tokenReserve: tokenReserve.toString() },
    safety: { score: report.score, level: report.level, signals: report.signals, bundleWallets: report.bundle?.wallets.length ?? 0 },
  }
}
