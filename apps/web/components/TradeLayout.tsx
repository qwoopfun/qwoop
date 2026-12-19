'use client'

import { CHART_MIN, DESK, GRIP, SIDE_DEFAULT, SIDE_MAX, SIDE_MIN, STEP, STEP_BIG, type SplitSizes, TABS_ONLY, clamp, clampBottom, readSizes } from '@/lib/tradeLayout'
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { type DockSide, askSide } from '@/lib/tradeDock'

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
 * The trading screen's three panels on a desktop screen (1024 px and wider): the chart, the trade panel on the
 * right and the trades and holders under the chart, with a handle on each seam. Drag a handle (or focus it
 * and use the arrow keys) to resize; double-click it to go back to the default. The sizes stay in this browser.
 * Below 1024 px the panels stack and the handles are gone.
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
      setSizes(readSizes(window.localStorage.getItem(store)))
    } catch {
      // storage blocked: the defaults
    }
  }, [store])

  useEffect(() => {
    const mq = window.matchMedia(DESK)
    const on = () => setDesk(mq.matches)
    on()
    mq.addEventListener('change', on)
    const el = col.current
    const ro = typeof ResizeObserver === 'undefined' || !el ? null : new ResizeObserver(() => setColH(el.clientHeight))
    if (el) {
      setColH(el.clientHeight)
      ro?.observe(el)
    }
    return () => {
      mq.removeEventListener('change', on)
      ro?.disconnect()
    }
  }, [])

  useEffect(() => {
    const el = aside.current
    if (!dock || !el || typeof IntersectionObserver === 'undefined') return
    // the bar steps aside once the panel's first ~100px (its Buy / Sell tabs) are on screen above it, not at its first pixel
    const io = new IntersectionObserver(([e]) => setPanelSeen(e?.isIntersecting === true), { rootMargin: '0px 0px -180px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [dock])

  // a dock button: the panel switches side, the page scrolls to it and the amount field takes the focus
  const toPanel = (s: DockSide) => {
    askSide(s)
    const el = aside.current
    if (!el) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
    window.setTimeout(() => el.querySelector<HTMLInputElement>('.pay input')?.focus({ preventScroll: true }), still ? 0 : 450)
  }

  const save = useCallback(
    (next: SplitSizes) => {
      setSizes(next)
      try {
        if (next.side === null && next.bottom === null) window.localStorage.removeItem(store)
        else window.localStorage.setItem(store, JSON.stringify(next))
      } catch {
        // storage blocked: the size holds until the page closes
      }
    },
    [store],
  )

  // the default bottom panel: 38% of the column, never squeezing the chart under its minimum
  const defBottom = colH > 0 ? clampBottom(colH * 0.38, colH) : 0
  const bottomPx = sizes.bottom === null ? defBottom : colH > 0 ? clampBottom(sizes.bottom, colH) : sizes.bottom
  const sidePx = sizes.side ?? SIDE_DEFAULT
  const shut = colH > 0 && bottomPx <= TABS_ONLY
  // the separator's value: the share of the column the chart takes (the pane before the handle)
  const chartPct = colH > 0 ? Math.round(((colH - GRIP - bottomPx) / colH) * 100) : 62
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

  const style = desk ? ({ '--side-w': `${sidePx}px`, '--bottom-h': colH > 0 ? `${bottomPx}px` : '38%' } as CSSProperties) : undefined
  return (
    <div ref={root} className={`tsplit${drag ? ` is-drag-${drag}` : ''}${shut ? ' bottom-shut' : ''}`} style={style}>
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
          aria-valuetext={shut ? 'Chart full height, trades and holders folded' : `Chart ${chartPct}% of the height`}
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
      <aside ref={aside} className="tside" aria-label={sideLabel}>
        {side}
      </aside>
      {dock && !desk && (
        <div className={`tdock${panelSeen ? ' is-away' : ''}`} aria-hidden={panelSeen ? true : undefined}>
          {dock.kind === 'deposit' ? (
            <button type="button" className="btn btn-brand" tabIndex={panelSeen ? -1 : undefined} onClick={() => toPanel('buy')}>
              Deposit in the Window
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-brand" tabIndex={panelSeen ? -1 : undefined} onClick={() => toPanel('buy')}>
                Buy {dock.ticker}
              </button>
              <button type="button" className="btn tdock-sell" tabIndex={panelSeen ? -1 : undefined} onClick={() => toPanel('sell')}>
                Sell
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
