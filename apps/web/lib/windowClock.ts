import { WINDOW_ROUNDS } from '@qwoop/curve'

/** The Window lasts WINDOW_ROUNDS blocks of about 2.8 s each (D7: the 2 px bar under its badge). */
export const WINDOW_SECONDS = Number(WINDOW_ROUNDS) * 2.8

/**
 * What the Window badge shows `nowMs` after a server count of `seconds` taken at `atMs`: whole seconds from 10 up,
 * tenths below (the last stretch is when people decide), never under zero, and the share of the Window still left.
 */
export function windowClock(seconds: number, atMs: number, nowMs: number): { left: number; label: string; share: number } {
  const left = Math.max(0, seconds - Math.max(0, nowMs - atMs) / 1000)
  const label = left >= 10 ? `${Math.ceil(left)}s` : `${left.toFixed(1)}s`
  const share = Math.min(1, Math.max(0, left / WINDOW_SECONDS))
  return { left, label, share }
}
