/**
 * The phone's Buy / Sell dock talks to the trade panel through one window event: the dock asks for a side,
 * the panel on the page switches to it. No shared state, so the panels stay as they are.
 */
export type DockSide = 'buy' | 'sell'
export const DOCK_EVENT = 'qwoop:trade-side'

/** `focus`: the keyboard asked (B / S), so the amount gets the cursor with its value selected: typing replaces it. */
export function askSide(side: DockSide, focus = false): void {
  window.dispatchEvent(new CustomEvent<{ side: DockSide; focus: boolean }>(DOCK_EVENT, { detail: { side, focus } }))
}

/** Subscribe to the dock; returns the unsubscribe. Ignores anything that is not a side. */
export function onDockSide(fn: (side: DockSide, focus: boolean) => void): () => void {
  const h = (e: Event) => {
    const d = (e as CustomEvent<{ side?: unknown; focus?: unknown } | null>).detail
    if (d && (d.side === 'buy' || d.side === 'sell')) fn(d.side, d.focus === true)
  }
  window.addEventListener(DOCK_EVENT, h)
  return () => window.removeEventListener(DOCK_EVENT, h)
}
