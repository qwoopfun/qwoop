import type { Candle } from '@qwoop/market'

/** A candle in dollars, and the dollars per ALGO at its close. */
export interface UsdCandle {
  open: number
  high: number
  low: number
  close: number
  k: number
}

/**
 * Turns a candle priced in ALGO into dollars at the ALGO price of its own time, read from USDC's candles
 * (ALGO per USDC, so a dollar's price in ALGO). With today's rate for the whole history, USDC itself
 * would show ALGO's move upside down and every token would carry it.
 *
 * `fine`: USDC's candles at the chart's own interval; `daily`: its daily ones, for times before those.
 * `now`: the live dollars per ALGO, for the newest candle. Without any USDC candle, `now` for all.
 */
export function usdConverter(fine: readonly Candle[], daily: readonly Candle[], now: number): (c: Candle) => UsdCandle {
  const sorted = (x: readonly Candle[]) => x.filter((c) => c.open > 0 && c.close > 0).sort((a, b) => a.time - b.time)
  const f = sorted(fine)
  const d = sorted(daily)
  /** The last candle that opened at or before `t`. */
  const at = (x: Candle[], t: number): Candle | null => {
    let lo = 0
    let hi = x.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (x[mid]!.time <= t) lo = mid + 1
      else hi = mid
    }
    return lo > 0 ? x[lo - 1]! : null
  }
  const newest = f[f.length - 1]
  const rates = (t: number): [number, number] => {
    const c = at(f, t)
    if (c !== null) {
      // the bucket still filling (or later than USDC's last trade) closes at the live price
      if (c === newest) return [c.time === t ? 1 / c.open : now, now]
      // USDC did not trade in this bucket: its last close holds
      return c.time === t ? [1 / c.open, 1 / c.close] : [1 / c.close, 1 / c.close]
    }
    const day = at(d, t) ?? d[0]
    return day === undefined ? [now, now] : [1 / day.close, 1 / day.close]
  }
  return (c) => {
    const [ko, kc] = rates(c.time)
    const open = c.open * ko
    // a dollar is a dollar: a hair of floating point must not paint USDC's candles red
    const raw = c.close * kc
    const close = Math.abs(raw / open - 1) < 1e-9 ? open : raw
    const mid = (ko + kc) / 2
    return { open, close, high: Math.max(open, close, c.high * mid), low: Math.min(open, close, c.low * mid), k: kc }
  }
}
