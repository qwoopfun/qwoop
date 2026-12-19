'use client'

import { useEffect } from 'react'

/**
 * On a phone or tablet, a token page opens on the token itself: its header, then the chart, with the live trade tape
 * just above it, one swipe up (Lucian, 18 Dec); the site's top bar stays. Only on a fresh open at the top of the
 * page, never when the browser restores a scroll position or a link points at an anchor.
 */
export function useLandOnHeader(ready = true, selector = '.tbar'): void {
  useEffect(() => {
    if (!ready || !window.matchMedia('(max-width: 1023px)').matches || window.location.hash !== '' || window.scrollY > 8) return
    const id = window.requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(selector)
      if (!el || window.scrollY > 8) return
      // the site's top bar stays on screen: the header lands just under it, not behind it
      const bar = document.querySelector<HTMLElement>('.topbar')?.offsetHeight ?? 0
      const top = el.getBoundingClientRect().top + window.scrollY - bar
      if (top > 8) window.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
    })
    return () => window.cancelAnimationFrame(id)
  }, [ready, selector])
}
