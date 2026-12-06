/**
 * Candles for the Qwoop Terminal charts.
 *
 * A print is one point on the price line: a trade, the creator's first buy at launch, or the
 * window settling. On the curve the print's price is the spot price right after it, x / y, which
 * with 6-decimal tokens is directly ALGO per whole token. Candles run from old to new; each
 * candle opens at the previous close, so the line has no gaps between buckets.
 */

import { type CurveParams, DEFAULT_PARAMS } from '@qwoop/curve'
import type { FactoryEventOf } from './events.js'

export interface Print {
  /** Unix seconds (the block timestamp). */
  readonly time: number
  /** ALGO per whole token. */
  readonly price: number
  /** Volume in microAlgo (ALGO that changed hands, fees included). */
  readonly volume: bigint
}

export interface Candle {
  /** Bucket start, unix seconds. */
  readonly time: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  /** microAlgo */
  readonly volume: bigint
  readonly trades: number
}

export const INTERVALS = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3_600,
  '4h': 14_400,
  '1d': 86_400,
} as const

export type IntervalName = keyof typeof INTERVALS

export class CandleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CandleError'
  }
}

/** Spot price on the curve, ALGO per whole token, for a given real ALGO and token reserve. */
export function curvePrice(realAlgo: bigint, tokenReserve: bigint, p: CurveParams = DEFAULT_PARAMS): number {
  if (tokenReserve <= 0n) throw new CandleError('token reserve must be positive')
  return Number(p.virtualAlgo + realAlgo) / Number(tokenReserve)
}

/** Opening price of every curve: V / supply. */
export function launchPrice(p: CurveParams = DEFAULT_PARAMS): number {
  return curvePrice(0n, p.supply, p)
}

/**
 * The print of a curve trade, of the creator's first buy at launch, or of the window settling
 * (one print for the whole window).
 */
export function curvePrint(
  event: FactoryEventOf<'Traded'> | FactoryEventOf<'CreatorBought'> | FactoryEventOf<'WindowSettled'>,
  time: number,
  p: CurveParams = DEFAULT_PARAMS,
): Print {
  const volume = event.name === 'WindowSettled' ? event.algoSpent : event.algo
  return { time, price: curvePrice(event.realAlgo, event.tokenReserve, p), volume }
}

export function bucketStart(time: number, interval: number): number {
  if (!Number.isInteger(interval) || interval <= 0) throw new CandleError('interval must be a positive integer')
  return Math.floor(time / interval) * interval
}

/**
 * Adds one print to the candles, returning a new array (the input is not changed).
 * `firstOpen` is the price before any print, used as the open of the very first candle
 * (on the curve: launchPrice()). Prints must arrive in time order.
 */
export function applyPrint(candles: readonly Candle[], print: Print, interval: number, firstOpen?: number): Candle[] {
  const start = bucketStart(print.time, interval)
  const last = candles[candles.length - 1]
  if (last !== undefined && start < last.time) throw new CandleError('prints must arrive in time order')

  if (last !== undefined && start === last.time) {
    const merged: Candle = {
      time: last.time,
      open: last.open,
      high: Math.max(last.high, print.price),
      low: Math.min(last.low, print.price),
      close: print.price,
      volume: last.volume + print.volume,
      trades: last.trades + 1,
    }
    return [...candles.slice(0, -1), merged]
  }

  const open = last?.close ?? firstOpen ?? print.price
  return [
    ...candles,
    {
      time: start,
      open,
      high: Math.max(open, print.price),
      low: Math.min(open, print.price),
      close: print.price,
      volume: print.volume,
      trades: 1,
    },
  ]
}

/** Builds candles from prints in any order (sorted by time, stable for equal times). */
export function buildCandles(prints: readonly Print[], interval: number, firstOpen?: number): Candle[] {
  const sorted = prints
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p.time - b.p.time || a.i - b.i)
    .map(({ p }) => p)
  let candles: Candle[] = []
  for (const p of sorted) candles = applyPrint(candles, p, interval, firstOpen)
  return candles
}

/** Fully diluted market cap in ALGO at a given price. */
export function marketCapAlgo(price: number, p: CurveParams = DEFAULT_PARAMS): number {
  return price * (Number(p.supply) / 1e6)
}
