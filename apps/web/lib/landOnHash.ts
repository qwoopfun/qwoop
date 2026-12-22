'use client'

import { useEffect } from 'react'

/** How long a page may still move under the reader after it opened: charts, tables and notes load above. */
const SETTLE_MS = 5_000

/**
 * A link to `#id` lands on that element even though it is drawn after the page: the browser looks for it once,
 * at navigation, and finds nothing. `ready` is when the element is on the page. Until the page settles it is
 * kept in place under the top bar; the first touch, wheel or key ends that at once.
 */
export function useLandOnHash(id: string, ready: boolean): void {
  useEffect(() => {
    if (!ready || window.location.hash !== `#${id}`) return
    const el = document.getElementById(id)
    if (el === null) return
    const fold = el.closest('details')
    if (fold !== null) fold.open = true
    const land = () => {
      const bar = document.querySelector<HTMLElement>('.topbar')?.offsetHeight ?? 0
      const off = el.getBoundingClientRect().top - bar - 12
      if (Math.abs(off) > 2) window.scrollBy({ top: off, behavior: 'instant' as ScrollBehavior })
    }
    const watch = new ResizeObserver(land)
    const acts = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
    const stop = () => {
      watch.disconnect()
      window.clearTimeout(timer)
      for (const a of acts) window.removeEventListener(a, stop)
    }
    const timer = window.setTimeout(stop, SETTLE_MS)
    for (const a of acts) window.addEventListener(a, stop, { passive: true })
    land()
    watch.observe(document.body)
    return stop
  }, [id, ready])
}
