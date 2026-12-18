/**
 * The phone's Buy / Sell dock talks to the trade panel through one window event: the dock asks for a side,
 * the panel on the page switches to it. No shared state, so the panels stay as they are.
 */
export type DockSide = 'buy' | 'sell'
export const DOCK_EVENT = 'qwoop:trade-side'

export function askSide(side: DockSide): void {
  window.dispatchEvent(new CustomEvent<DockSide>(DOCK_EVENT, { detail: side }))
}

/** Subscribe to the dock; returns the unsubscribe. Ignores anything that is not a side. */
export function onDockSide(fn: (side: DockSide) => void): () => void {
  const h = (e: Event) => {
    const d = (e as CustomEvent<unknown>).detail
    if (d === 'buy' || d === 'sell') fn(d)
  }
  window.addEventListener(DOCK_EVENT, h)
  return () => window.removeEventListener(DOCK_EVENT, h)
}
