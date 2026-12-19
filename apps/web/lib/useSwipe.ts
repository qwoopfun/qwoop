import { type TouchEvent, useRef } from 'react'
import { swipeDir } from './gesture'

/** True when the touch starts in something that scrolls sideways itself (a wide table): its swipe is its own. */
function inScroller(target: EventTarget | null, root: Element): boolean {
  let el = target instanceof Element ? target : null
  while (el && el !== root) {
    if (el.scrollWidth > el.clientWidth + 2) {
      const o = getComputedStyle(el).overflowX
      if (o === 'auto' || o === 'scroll') return true
    }
    el = el.parentElement
  }
  return false
}

/** A sideways swipe on a touch screen, for moving between tabs: spread the handlers on the swiped element. */
export function useSwipe(on: (dir: 'next' | 'prev') => void) {
  const start = useRef<{ x: number; y: number; t: number } | null>(null)
  return {
    onTouchStart: (e: TouchEvent<HTMLElement>) => {
      const p = e.touches[0]
      start.current = p && e.touches.length === 1 && !inScroller(e.target, e.currentTarget) ? { x: p.clientX, y: p.clientY, t: e.timeStamp } : null
    },
    onTouchEnd: (e: TouchEvent<HTMLElement>) => {
      const s = start.current
      start.current = null
      const p = e.changedTouches[0]
      if (!s || !p) return
      const d = swipeDir(p.clientX - s.x, p.clientY - s.y, e.timeStamp - s.t)
      if (d) on(d)
    },
    onTouchCancel: () => {
      start.current = null
    },
  }
}
