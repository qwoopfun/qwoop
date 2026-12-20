/**
 * API data into the views the pages already render (lib/view.ts), so the live site and the demo
 * share every component. Numbers stay as the indexer computed them from the chain.
 */

import { launchPrice } from '@qwoop/market'
import { type Candle, type HolderRow, type LaunchDetail, type LaunchSummary, type Thesis, type TradeRow, micro } from './api'
import { cidOfUrl } from './image'
import type { HolderView, Stage, TokenView } from './view'

/** Seconds per block on Algorand (the Window is counted in blocks). */
export const BLOCK_SECONDS = 2.8

/** A stable pair of hues from the asset id: the token's tile colour until it has an image. */
export function hueOf(asset: string): readonly [number, number] {
  let h = 0
  for (const ch of asset) h = (h * 31 + ch.charCodeAt(0)) % 360
  return [h, (h + 40) % 360]
}

export function stageOf(status: LaunchSummary['status']): Stage {
  if (status === 'window') return 'window'
  if (status === 'graduated') return 'graduated'
  // 'completed': the curve is full and waits for the graduation (a few blocks)
  return 'curve'
}

/** Seconds left in the Window, from the round the indexer last saw. */
export function windowSecondsLeft(l: Pick<LaunchSummary, 'status' | 'windowEndsRound'>, round: bigint | null): number {
  if (l.status !== 'window' || round === null) return 0
  return Math.max(0, Math.round(Number(BigInt(l.windowEndsRound) - round) * BLOCK_SECONDS))
}

/** Candles into the prints the chart builds its own candles from (open, high, low, close, in order). */
export function candlePrints(candles: readonly Candle[]): { time: number; price: number; volume: number }[] {
  const out: { time: number; price: number; volume: number }[] = []
  for (const c of candles) {
    out.push({ time: c.t, price: Number(c.o), volume: 0 })
    out.push({ time: c.t + 1, price: Number(c.h), volume: 0 })
    out.push({ time: c.t + 2, price: Number(c.l), volume: 0 })
    out.push({ time: c.t + 59, price: Number(c.c), volume: micro(c.v) })
  }
  return out
}

/** The feed's sparkline: hourly closes as prints. */
export function sparkPrints(l: LaunchSummary): { time: number; price: number; volume: number }[] {
  const now = Math.floor(Date.now() / 1000)
  return l.spark.map((p, i) => ({ time: now - (l.spark.length - i) * 3_600, price: Number(p), volume: 0 }))
}

const EMPTY_SAFETY: TokenView['safety'] = { score: 0, level: 'caution', signals: [], bundleWallets: 0 }

/** A feed row: everything the list and the cards show. */
export function summaryView(l: LaunchSummary, round: bigint | null): TokenView {
  const stage = stageOf(l.status)
  // the curve's price, in the Window too: the creator's first buy at launch (factories from 1.1)
  // moves the curve before the Window opens, and the API's market cap and changes use this price
  const price = Number(l.price)
  return {
    asset: l.assetId,
    name: l.name,
    ticker: l.ticker,
    about: '',
    hue: hueOf(l.assetId),
    creator: l.creator,
    factoryAppId: l.factoryAppId,
    launchTime: l.launchedAt,
    stage,
    windowSecondsLeft: windowSecondsLeft(l, round),
    windowDepositors: l.windowDepositors,
    windowAlgo: micro(l.windowTotal),
    windowPrice: 0,
    price,
    marketCap: Number(l.marketCap),
    progress: Math.floor(l.progressBps / 100),
    holders: l.holders,
    trades: l.trades,
    volume24h: micro(l.volume24h),
    volumes: { m5: 0, h1: micro(l.volume1h), h6: 0 },
    change24h: l.change24hBps / 100,
    creatorEarned: 0,
    prints: sparkPrints(l),
    firstOpen: launchPrice(),
    topHolders: [],
    recentTrades: [],
    curve: { realAlgo: l.realAlgo, tokenReserve: l.tokenReserve },
    safety: l.safety ? { score: l.safety.score, level: l.safety.level, signals: [], bundleWallets: 0 } : EMPTY_SAFETY,
    imageCid: cidOfUrl(l.url),
  }
}

const TAG = (h: HolderRow): HolderView['tag'] => (h.isCreator ? (BigInt(h.locked) > 0n ? 'creator (locked)' : 'creator') : null)

export interface LiveExtras {
  /** The launch on chain: its factory and its number there (see lib/launch.ts). */
  factoryAppId: string
  launchId: string
  /** The launch is complete and waits for its graduation (trading pauses for a few blocks). */
  graduating: boolean
  /** The way out if graduation never comes: sells reopen at this time (unix seconds), null otherwise. */
  exitOpensAt: number | null
  /** Holders that are not wallets (the Tinyman pool, the BurnVault), shown apart. */
  pool: { algo: number; tokens: number } | null
  theses: Thesis[]
  poolAddress: string | null
}

/** The token page: the launch, its last trades, holders, candles and theses. */
/**
 * The chart's candles topped up: `fresh` starts at the last kept candle (which may have grown since) and runs to
 * now, so every kept candle from fresh[0].t on is replaced. At most `max` are kept, the newest.
 */
export function mergeCandles(kept: readonly Candle[], fresh: readonly Candle[], max: number): readonly Candle[] {
  const first = fresh[0]
  if (first === undefined) return kept
  const merged = [...kept.filter((c) => c.t < first.t), ...fresh]
  return merged.length > max ? merged.slice(merged.length - max) : merged
}

export function detailView(d: LaunchDetail, trades: TradeRow[], holders: HolderRow[], candles: Candle[], theses: Thesis[], round: bigint | null): { view: TokenView; extras: LiveExtras } {
  const l = d.launch
  const base = summaryView(l, round)
  const now = Math.floor(Date.now() / 1000)
  const vol = { m5: 0, h1: 0, h6: 0 }
  for (const c of candles) {
    const age = now - c.t
    const v = micro(c.v)
    if (age <= 300) vol.m5 += v
    if (age <= 3_600) vol.h1 += v
    if (age <= 21_600) vol.h6 += v
  }
  const about = theses.find((t) => t.kind === 'launch' && t.author === l.creator)?.body ?? ''
  const wallets = holders.filter((h) => h.kind === 'wallet')
  const view: TokenView = {
    ...base,
    about,
    windowPrice: d.window.settlement?.price ? Number(d.window.settlement.price) : 0,
    windowVesting: d.window.vesting ?? null,
    volumes: candles.length > 0 ? vol : base.volumes,
    creatorEarned: micro(l.creatorFees),
    prints: candlePrints(candles),
    topHolders: wallets.map((h) => ({ address: h.address, bps: h.bps, tokens: micro(h.total), tag: TAG(h), lockedTokens: micro(h.inLocker ?? '0') })),
    recentTrades: trades.map((t) => ({ id: `${t.txid}:${t.eventIndex ?? 0}`, time: t.time, trader: t.trader ?? '', side: t.side, algo: micro(t.algo), tokens: micro(t.tokens), price: Number(t.price) })),
    safety: { score: d.safety.score, level: d.safety.level, signals: d.safety.signals, bundleWallets: 0 },
    links: d.links ?? null,
  }
  return {
    view,
    extras: {
      factoryAppId: l.factoryAppId,
      launchId: l.launchId,
      graduating: l.status === 'completed',
      exitOpensAt: l.status === 'completed' ? (l.exitOpensAt ?? null) : null,
      pool: d.graduation ? { algo: micro(d.graduation.poolAlgo), tokens: micro(d.graduation.poolTokens) } : null,
      theses: theses.filter((t) => !(t.kind === 'launch' && t.author === l.creator)),
      poolAddress: l.poolAddress,
    },
  }
}
