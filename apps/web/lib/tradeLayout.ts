/** The resizable trading layout's sizes (components/TradeLayout.tsx): pure, so the tests can read them. */

/** The trade panel's width on a desktop screen, in pixels. */
export const SIDE_MIN = 280
export const SIDE_MAX = 480
export const SIDE_DEFAULT = 340
/** The lowest the chart goes while the bottom panel grows, and the bottom panel's height when only its tab bar shows. */
export const CHART_MIN = 240
export const TABS_ONLY = 41
/** The handles' width: the drag target around the 1 px seam. */
export const GRIP = 7
/** A drag that leaves the bottom panel less than this above its tab bar snaps it shut. */
const SNAP = 32
/** One arrow-key press, and one with Shift held. */
export const STEP = 16
export const STEP_BIG = 64

export const DESK = '(min-width: 1024px)'

export interface SplitSizes {
  /** The trade panel's width (px), or null for the default. */
  readonly side: number | null
  /** The bottom panel's height (px), or null for the default share of the column. */
  readonly bottom: number | null
  /** The split view (panels fixed on screen) instead of the scrolling page; the page is the default. */
  readonly split?: boolean
}

/**
 * The split view is one choice for every trading page (the token page and the Terminal's /m share the chart's
 * button), so it is kept under its own key: 'split' or 'flow'. The sizes stay per kind of page.
 */
export const MODE_KEY = 'qwoop-layout-mode'

/** The split view from the shared key; before that key existed the choice was kept with each page's sizes. */
export function readSplit(mode: string | null, sizes: SplitSizes): boolean {
  return mode === 'split' || (mode === null && sizes.split === true)
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Reads the saved sizes; anything unreadable counts as "default". */
export function readSizes(raw: string | null): SplitSizes {
  if (!raw) return { side: null, bottom: null }
  try {
    const v = JSON.parse(raw) as { side?: unknown; bottom?: unknown; split?: unknown }
    const side = typeof v.side === 'number' && Number.isFinite(v.side) ? clamp(Math.round(v.side), SIDE_MIN, SIDE_MAX) : null
    const bottom = typeof v.bottom === 'number' && Number.isFinite(v.bottom) && v.bottom >= TABS_ONLY ? Math.round(v.bottom) : null
    return v.split === true ? { side, bottom, split: true } : { side, bottom }
  } catch {
    return { side: null, bottom: null }
  }
}

/**
 * The bottom panel's height: at least its tab bar, at most what leaves the chart its minimum. A drag (`snap`)
 * that ends close to the tab bar shuts the panel; a key press moves it by its exact step.
 */
export function clampBottom(want: number, column: number, snap = false): number {
  const max = Math.max(TABS_ONLY, column - GRIP - CHART_MIN)
  const v = clamp(Math.round(want), TABS_ONLY, max)
  return snap && v < TABS_ONLY + SNAP ? TABS_ONLY : v
}

/** What the chart keeps when the bottom panel opens at its default height. */
export const CHART_KEEP = 300
/** The bottom panel's default height at least, while the chart keeps CHART_KEEP. */
export const BOTTOM_DEFAULT_MIN = 320

/**
 * The split view's bottom panel by default: 45% of the column, and at least 320 px while the chart keeps 300 px
 * (a short window in split view still shows 6-8 rows, not 3-4: a trader's feedback, 20 Dec).
 */
export function defaultBottom(column: number): number {
  return clampBottom(Math.max(column * 0.45, Math.min(BOTTOM_DEFAULT_MIN, column - GRIP - CHART_KEEP)), column)
}
