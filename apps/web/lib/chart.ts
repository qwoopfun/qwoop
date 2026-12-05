import type { Candle } from '@qwoop/market'

/** A chart slot: a candle, or a stretch with no trade (flat at the last close, no volume). */
export interface Slot extends Candle {
  readonly gap: boolean
}

/**
 * The last `max` slots of `sec` seconds up to the bucket of `until`, old to new. A bucket without a
 * trade becomes a flat slot at the previous close, so the time axis is even and a quiet hour looks
 * quiet instead of disappearing. Candles off the bucket grid (they should not be) are kept as they are.
 */
export function fillGaps(candles: readonly Candle[], sec: number, until: number, max: number): Slot[] {
  if (candles.length === 0 || max <= 0) return []
  const sorted = [...candles].sort((a, b) => a.time - b.time)
  if (sorted.some((c) => c.time % sec !== 0)) return sorted.slice(-max).map((c) => ({ ...c, gap: false }))
  const last = sorted[sorted.length - 1]!
  const end = Math.max(last.time, Math.floor(until / sec) * sec)
  const start = Math.max(sorted[0]!.time, end - (max - 1) * sec)
  const at = new Map(sorted.map((c) => [c.time, c]))
  // the close before the first slot shown
  let prev = sorted[0]!.open
  for (const c of sorted) {
    if (c.time >= start) break
    prev = c.close
  }
  const out: Slot[] = []
  for (let t = start; t <= end; t += sec) {
    const c = at.get(t)
    if (c) {
      out.push({ ...c, gap: false })
      prev = c.close
    } else {
      out.push({ time: t, open: prev, high: prev, low: prev, close: prev, volume: 0n, trades: 0, gap: true })
    }
  }
  return out
}

/** About `count` round values between lo and hi (1, 2 or 5 times a power of ten apart), for the price axis. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!(hi > lo)) return [lo]
  const rough = (hi - lo) / Math.max(1, count - 1)
  const mag = 10 ** Math.floor(Math.log10(rough))
  const norm = rough / mag
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)))
  return out
}
