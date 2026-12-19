/** The touch gestures' decisions, kept pure so they can be tested without a browser. */

/** A horizontal swipe between tabs: long enough, mostly sideways and quick. null for a scroll or a tap. */
export function swipeDir(dx: number, dy: number, ms: number): 'next' | 'prev' | null {
  if (ms <= 0 || ms > 700) return null
  if (Math.abs(dx) < 56) return null
  if (Math.abs(dx) < Math.abs(dy) * 1.6) return null
  // the finger moves left to bring the next tab in, as in every phone app
  return dx < 0 ? 'next' : 'prev'
}

/** The bottom sheet's drag: it closes past 80 px down, or on a flick faster than 0.5 px per ms. */
export function sheetCloses(dy: number, ms: number): boolean {
  if (dy <= 0) return false
  if (dy > 80) return true
  return dy > 12 && ms > 0 && dy / ms > 0.5
}

/** How far the sheet follows the finger: freely downwards, with a strong brake upwards. */
export function sheetOffset(dy: number): number {
  return dy >= 0 ? dy : -Math.min(24, Math.sqrt(-dy) * 2)
}

/** The next tab in a list for a swipe, staying at the ends. */
export function stepTab<T>(tabs: readonly T[], at: T, dir: 'next' | 'prev'): T {
  const i = tabs.indexOf(at)
  if (i < 0) return at
  const j = dir === 'next' ? Math.min(tabs.length - 1, i + 1) : Math.max(0, i - 1)
  return tabs[j] ?? at
}
