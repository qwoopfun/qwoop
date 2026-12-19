/**
 * Short vibrations on phones that have them (Android Chrome; iOS Safari has no Vibration API, so nothing happens
 * there). Only on a touch screen, never with reduced motion asked for, and never throws.
 */
function buzz(pattern: number | number[]): void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  try {
    if (!window.matchMedia('(pointer: coarse)').matches) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    navigator.vibrate(pattern)
  } catch {
    // a browser that blocks it: the tap still works
  }
}

/** A tap on a preset, a side switch or a tab: one 8 ms tick. */
export const tick = (): void => buzz(8)

/** A transaction confirmed in a block: a short double pulse. */
export const confirmed = (): void => buzz([12, 30, 18])
