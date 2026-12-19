'use client'

import { useEffect } from 'react'

/**
 * On a phone or tablet, a token page opens on the token itself: its header, then the chart, with the site's top
 * bar and the live trade tape just above, one swipe up (Lucian, 18 Dec). Only on a fresh open at the top of the
 * page, never when the browser restores a scroll position or a link points at an anchor.
 */
export function useLandOnHeader(ready = true, selector = '.tbar'): void {
  useEffect(() => {
    if (!ready || !window.matchMedia('(max-width: 1023px)').matches || window.location.hash !== '' || window.scrollY > 8) return
    const id = window.requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(selector)
      if (!el || window.scrollY > 8) return
      const top = el.getBoundingClientRect().top + window.scrollY
      if (top > 8) window.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
    })
    return () => window.cancelAnimationFrame(id)
  }, [ready, selector])
}
