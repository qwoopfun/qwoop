'use client'

import { CHART_MIN, DESK, GRIP, SIDE_DEFAULT, SIDE_MAX, SIDE_MIN, STEP, STEP_BIG, MODE_KEY, type SplitSizes, TABS_ONLY, clamp, clampBottom, defaultBottom, readSizes, readSplit } from '@/lib/tradeLayout'
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type DockSide, askSide } from '@/lib/tradeDock'
import { sheetCloses, sheetOffset } from '@/lib/gesture'
import { tick } from '@/lib/haptics'
import { otherDialogOpen } from '@/lib/keys'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { LayoutModeContext } from '@/lib/layoutMode'

interface Props {
  /** localStorage key for the sizes (one per kind of page). */
  readonly store: string
  readonly chart: ReactNode
  readonly chartLabel: string
  readonly side: ReactNode
  readonly sideLabel: string
  readonly bottom: ReactNode
  /** Extra class on the bottom panel (the Terminal's has no calls column). */
  readonly bottomClass?: string
  /** The phone's sticky dock: Buy and Sell, or a single Deposit during the Window. Left out, no dock. */
  readonly dock?: { readonly ticker: string; readonly kind: 'trade' | 'deposit' }
}

/**
 * The trading screen on a desktop screen (1024 px and wider): the chart, the trade panel on the right and the
 * trades and holders under the chart. By default the page scrolls as a whole: the full list runs under the chart
 * and the trade panel stays on screen beside it (a trader's feedback, 20 Dec; Neon). The chart's Split button
 * (lib/layoutMode.ts) fixes the panels on screen instead, each scrolling on its own, with a handle on each seam:
 * drag a handle (or focus it and use the arrow keys) to resize, double-click it to go back to the default. The
 * choice and the sizes stay in this browser.
 * Below 1024 px the panels stack and the handles are gone; there the dock's Buy and Sell open the trade panel as a
 * bottom sheet (drag its handle down, tap outside or press Escape to close it) that rides above the keyboard.
 */
export function TradeLayout({ store, chart, chartLabel, side, sideLabel, bottom, bottomClass, dock }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const aside = useRef<HTMLElement>(null)
  // the dock hides while the trade panel itself is on screen: it would only cover the panel's own button
  const [panelSeen, setPanelSeen] = useState(false)
  const col = useRef<HTMLDivElement>(null)
  const [sizes, setSizes] = useState<SplitSizes>({ side: null, bottom: null })
  const [colH, setColH] = useState(0)
  const [desk, setDesk] = useState(false)
  const [drag, setDrag] = useState<'v' | 'h' | null>(null)
  const start = useRef({ pos: 0, size: 0 })

  // the saved sizes, read once in the browser (the server renders the defaults)
  useEffect(() => {
    try {
      const saved = readSizes(window.localStorage.getItem(store))
      const mode = window.localStorage.getItem(MODE_KEY)
      const split = readSplit(mode, saved)
      setSizes(split ? { side: saved.side, bottom: saved.bottom, split: true } : { side: saved.side, bottom: saved.bottom })
      // the choice saved the old way moves to the shared key now, before a resize rewrites the sizes without it
      // (after setSizes: a full storage that refuses the write must not lose what was just read)
      if (mode === null && split) window.localStorage.setItem(MODE_KEY, 'split')
    } catch {
      // storage blocked: the defaults
    }
  }, [store])

  useEffect(() => {
    const mq = window.matchMedia(DESK)
    const on = () => setDesk(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])

  // a boolean, not the dock object: a parent passing dock={{...}} inline must not re-create the observer on every render
  const watchDock = dock !== undefined && !desk
  useEffect(() => {
    const el = aside.current
    if (!watchDock || !el || typeof IntersectionObserver === 'undefined') return
    // the bar steps aside once the panel's first ~100px (its Buy / Sell tabs) are on screen above it, not at its first pixel
    const io = new IntersectionObserver((entries) => setPanelSeen(entries[entries.length - 1]?.isIntersecting === true), { rootMargin: '0px 0px -180px 0px' })
    io.observe(el)
    // a stale "seen" must not outlive the observer: when the dock comes back, the first callback sets it again
    return () => {
      io.disconnect()
      setPanelSeen(false)
    }
  }, [watchDock])

  // the phone's bottom sheet (D5): the trade panel slides up over the page instead of the page scrolling down to it
  const [sheet, setSheet] = useState<'off' | 'on' | 'closing'>('off')
  // the dock is out of the way (and out of the Tab order) once the panel is in view or open as a sheet
  const dockAway = panelSeen || sheet !== 'off'
  const [hold, setHold] = useState(0)
  const [dragY, setDragY] = useState<number | null>(null)
  const grab = useRef<{ y: number; t: number; id: number } | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  // the open sheet is a modal: Tab stays inside it (Escape is handled below, after any dialog on top of it)
  useFocusTrap(sheet === 'on', { ref: aside })
  const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const finish = useCallback(() => {
    setSheet('off')
    setDragY(null)
    const el = aside.current
    el?.style.removeProperty('--kb')
    el?.style.removeProperty('--vvh')
    opener.current?.focus({ preventScroll: true })
    opener.current = null
  }, [])
  const closeSheet = useCallback(() => {
    if (still()) finish()
    else setSheet((s) => (s === 'on' ? 'closing' : s))
  }, [finish])

  // a dock button: the panel switches side and opens as a sheet
  const toPanel = (s: DockSide) => {
    askSide(s)
    tick()
    const el = aside.current
    if (!el) return
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // the panel leaves the page's flow while it is a sheet: a spacer of its height keeps the page from jumping
    setHold(el.offsetHeight)
    setSheet('on')
  }

  const sheetOpen = sheet !== 'off'
  useEffect(() => {
    if (!sheetOpen) return
    const el = aside.current
    const root = document.documentElement
    // the page behind stays still (globals.css, html.tsheet-open): html and body both, since iOS Safari scrolls the body
    // otherwise, and no scroll chaining from a sheet too short to scroll. A class, not saved inline styles: a wallet or
    // palette dialog that sets its own overflow is never restored over, whichever closes first
    root.classList.add('tsheet-open')
    const onKey = (e: globalThis.KeyboardEvent) => {
      // the wallet or the palette open over the sheet closes first
      if (e.key === 'Escape' && !e.defaultPrevented && !otherDialogOpen(aside.current)) closeSheet()
    }
    window.addEventListener('keydown', onKey)
    // the on-screen keyboard: the sheet sits on top of it and never grows taller than what is left of the screen
    const vv = window.visualViewport
    const fit = () => {
      if (!vv || !el) return
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
      el.style.setProperty('--kb', `${Math.round(kb)}px`)
      el.style.setProperty('--vvh', `${Math.round(vv.height)}px`)
    }
    fit()
    vv?.addEventListener('resize', fit)
    vv?.addEventListener('scroll', fit)
    return () => {
      root.classList.remove('tsheet-open')
      window.removeEventListener('keydown', onKey)
      vv?.removeEventListener('resize', fit)
      vv?.removeEventListener('scroll', fit)
    }
  }, [sheetOpen, closeSheet])

  useEffect(() => {
    if (sheet === 'on') aside.current?.focus({ preventScroll: true })
    // the closing slide ends the sheet; a timer too, in case the animation event never comes
    if (sheet !== 'closing') return
    const done = window.setTimeout(finish, 320)
    return () => window.clearTimeout(done)
  }, [sheet, finish])

  // a desktop-wide window has no sheet
  useEffect(() => {
    if (desk && sheet !== 'off') finish()
  }, [desk, sheet, finish])

  const gripDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || sheet !== 'on') return
    e.currentTarget.setPointerCapture(e.pointerId)
    grab.current = { y: e.clientY, t: e.timeStamp, id: e.pointerId }
    setDragY(0)
  }
  const gripMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = grab.current
    if (!g || g.id !== e.pointerId) return
    setDragY(sheetOffset(e.clientY - g.y))
  }
  const gripCancel = () => {
    grab.current = null
    setDragY(null)
  }
  const gripUp = (e: PointerEvent<HTMLDivElement>) => {
    const g = grab.current
    if (!g || g.id !== e.pointerId) return
    grab.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    const dy = e.clientY - g.y
    if (sheetCloses(dy, e.timeStamp - g.t)) {
      // the slide out starts from where the finger left the sheet
      setDragY(Math.max(0, dy))
      closeSheet()
    } else setDragY(null)
  }

  const save = useCallback(
    (next: SplitSizes) => {
      setSizes(next)
      try {
        // the sizes per kind of page, the split view in the shared key (toggleSplit)
        if (next.side === null && next.bottom === null) window.localStorage.removeItem(store)
        else window.localStorage.setItem(store, JSON.stringify({ side: next.side, bottom: next.bottom }))
      } catch {
        // storage blocked: the size holds until the page closes
      }
    },
    [store],
  )

  // the default bottom panel: 45% of the column and at least 320 px while the chart keeps 300 (lib/tradeLayout.ts)
  const defBottom = colH > 0 ? defaultBottom(colH) : 0
  const bottomPx = sizes.bottom === null ? defBottom : colH > 0 ? clampBottom(sizes.bottom, colH) : sizes.bottom
  const sidePx = sizes.side ?? SIDE_DEFAULT
  const split = desk && sizes.split === true
  const shut = split && colH > 0 && bottomPx <= TABS_ONLY
  // the separator's value: the share of the column the chart takes (the pane before the handle)
  const chartPct = colH > 0 ? Math.round(((colH - GRIP - bottomPx) / colH) * 100) : 55
  const chartMinPct = colH > 0 ? Math.round((CHART_MIN / colH) * 100) : 0
  const chartMaxPct = colH > 0 ? Math.round(((colH - GRIP - TABS_ONLY) / colH) * 100) : 100

  const down = (kind: 'v' | 'h') => (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = kind === 'v' ? { pos: e.clientX, size: sidePx } : { pos: e.clientY, size: bottomPx }
    setDrag(kind)
  }
  const move = (kind: 'v' | 'h') => (e: PointerEvent<HTMLDivElement>) => {
    if (drag !== kind) return
    const d = (kind === 'v' ? e.clientX : e.clientY) - start.current.pos
    // the handle moves with the pointer: left widens the trade panel, down shrinks the bottom panel
    if (kind === 'v') setSizes((s) => ({ ...s, side: clamp(Math.round(start.current.size - d), SIDE_MIN, SIDE_MAX) }))
    else setSizes((s) => ({ ...s, bottom: clampBottom(start.current.size - d, colH, true) }))
  }
  const up = (kind: 'v' | 'h') => (e: PointerEvent<HTMLDivElement>) => {
    if (drag !== kind) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    setDrag(null)
    save(sizes)
  }
  const key = (kind: 'v' | 'h') => (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? STEP_BIG : STEP
    if (kind === 'v') {
      const to = e.key === 'ArrowLeft' ? sidePx + step : e.key === 'ArrowRight' ? sidePx - step : e.key === 'Home' ? SIDE_MIN : e.key === 'End' ? SIDE_MAX : null
      if (to === null) return
      e.preventDefault()
      save({ ...sizes, side: clamp(to, SIDE_MIN, SIDE_MAX) })
    } else {
      // up raises the seam (a taller bottom panel), down lowers it until only the tab bar shows
      const to = e.key === 'ArrowUp' ? bottomPx + step : e.key === 'ArrowDown' ? bottomPx - step : e.key === 'Home' ? colH : e.key === 'End' ? TABS_ONLY : null
      if (to === null) return
      e.preventDefault()
      save({ ...sizes, bottom: clampBottom(to, colH) })
    }
  }
  const reset = (kind: 'v' | 'h') => () => save(kind === 'v' ? { ...sizes, side: null } : { ...sizes, bottom: null })

  // the column is measured only in the split view, before the paint (the flowing page grows with every row and
  // needs no sizes): entering the split view never shows a frame sized from the long page
  useLayoutEffect(() => {
    const el = col.current
    if (!split || !el) return
    const measure = () => setColH(el.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [split])
  // a stable toggle: dragging a handle changes the sizes on every pixel, the chart's button must not re-render with them
  const sizesNow = useRef(sizes)
  useEffect(() => {
    sizesNow.current = sizes
  }, [sizes])
  const toggleSplit = useCallback(() => {
    const cur = sizesNow.current
    const on = cur.split !== true
    save(on ? { ...cur, split: true } : { side: cur.side, bottom: cur.bottom })
    try {
      window.localStorage.setItem(MODE_KEY, on ? 'split' : 'flow')
    } catch {
      // storage blocked: the view holds until the page closes
    }
    // the split view fills the window from the top of the page
    if (on && window.scrollY > 0) window.scrollTo(0, 0)
  }, [save])
  const layout = useMemo(() => ({ mode: desk ? (split ? ('split' as const) : ('flow' as const)) : ('stack' as const), toggle: toggleSplit }), [desk, split, toggleSplit])
  // the page's mode on <html> for the rules outside this box (the flowing page's scroll padding), in place of
  // an html:has() that the browser would recheck on every row the live page adds
  useLayoutEffect(() => {
    const html = document.documentElement
    html.dataset.tradeLayout = layout.mode
    return () => {
      delete html.dataset.tradeLayout
    }
  }, [layout.mode])

  const style = desk ? ({ '--side-w': `${sidePx}px`, '--bottom-h': colH > 0 ? `${bottomPx}px` : '45%' } as CSSProperties) : undefined
  return (
    <LayoutModeContext.Provider value={layout}>
    <div ref={root} className={`tsplit ${split ? 'is-split' : 'is-flow'}${drag ? ` is-drag-${drag}` : ''}${shut ? ' bottom-shut' : ''}`} style={style}>
      <div ref={col} className="tsplit-main">
        <section className="tchart" aria-label={chartLabel}>
          {chart}
        </section>
        <div
          className="split split-h"
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="Resize the chart and the panel under it"
          aria-valuenow={chartPct}
          aria-valuemin={chartMinPct}
          aria-valuemax={chartMaxPct}
          aria-valuetext={shut ? 'Chart full height, the panel under it folded' : `Chart ${chartPct}% of the height`}
          title="Drag to resize, double-click to reset"
          onPointerDown={down('h')}
          onPointerMove={move('h')}
          onPointerUp={up('h')}
          onPointerCancel={up('h')}
          onKeyDown={key('h')}
          onDoubleClick={reset('h')}
        />
        <div className={`tbottom${bottomClass ? ` ${bottomClass}` : ''}`}>{bottom}</div>
      </div>
      <div
        className="split split-v"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize the trade panel"
        aria-valuenow={sidePx}
        aria-valuemin={SIDE_MIN}
        aria-valuemax={SIDE_MAX}
        aria-valuetext={`Trade panel ${sidePx} pixels wide`}
        title="Drag to resize, double-click to reset"
        onPointerDown={down('v')}
        onPointerMove={move('v')}
        onPointerUp={up('v')}
        onPointerCancel={up('v')}
        onKeyDown={key('v')}
        onDoubleClick={reset('v')}
      />
      {sheet !== 'off' && <div className="tside-hold" style={{ height: hold }} aria-hidden />}
      {sheet !== 'off' && <div className={`tsheet-scrim${sheet === 'closing' ? ' is-out' : ''}`} onClick={closeSheet} aria-hidden />}
      <aside
        ref={aside}
        className={`tside${sheet !== 'off' ? ' is-sheet' : ''}${sheet === 'closing' ? ' is-closing' : ''}${dragY !== null && sheet === 'on' ? ' is-drag' : ''}`}
        aria-label={sideLabel}
        role={sheet !== 'off' ? 'dialog' : undefined}
        aria-modal={sheet !== 'off' ? true : undefined}
        tabIndex={sheet !== 'off' ? -1 : undefined}
        style={sheet !== 'off' && dragY !== null ? { transform: `translateY(${dragY}px)` } : undefined}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget && e.animationName === 'tsheet-out') finish()
        }}
      >
        {sheet !== 'off' && (
          <div className="tsheet-grip" onPointerDown={gripDown} onPointerMove={gripMove} onPointerUp={gripUp} onPointerCancel={gripCancel}>
            <i aria-hidden />
            <button type="button" className="tsheet-x" aria-label="Close the trade panel" onClick={closeSheet} onPointerDown={(e) => e.stopPropagation()}>
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        )}
        {side}
      </aside>
      {dock && !desk && (
        <div className={`tdock${dockAway ? ' is-away' : ''}`} aria-hidden={dockAway ? true : undefined}>
          {dock.kind === 'deposit' ? (
            <button type="button" className="btn btn-brand" tabIndex={dockAway ? -1 : undefined} onClick={() => toPanel('buy')}>
              Deposit in the Window
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-brand" tabIndex={dockAway ? -1 : undefined} onClick={() => toPanel('buy')}>
                Buy {dock.ticker}
              </button>
              <button type="button" className="btn tdock-sell" tabIndex={dockAway ? -1 : undefined} onClick={() => toPanel('sell')}>
                Sell
              </button>
            </>
          )}
        </div>
      )}
    </div>
    </LayoutModeContext.Provider>
  )
}
