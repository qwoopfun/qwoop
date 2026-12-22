'use client'

import { useEffect, useRef } from 'react'
import { fmtPrice } from './format'

/**
 * The tab shows the price (D3) while it is in the background: "0.000572 · QWOOP · Qwoop", for a trader with
 * ten tabs open. Written at most every 2 s. In front, the page keeps its own title: the price is on the screen
 * already, and a search engine that runs the page would otherwise file it under a number.
 */
export function useLiveTitle(price: number | null, ticker: string | null): void {
  const own = useRef<string | null>(null)
  const last = useRef(0)
  const text = price === null || !Number.isFinite(price) || price <= 0 || !ticker ? null : `${fmtPrice(price)} · ${ticker} · Qwoop`
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined
    const write = () => {
      last.current = Date.now()
      if (text !== null && document.hidden) document.title = text
    }
    const turn = () => {
      clearTimeout(pending)
      if (document.hidden) {
        own.current ??= document.title
        write()
      } else if (own.current !== null) {
        document.title = own.current
        own.current = null
      }
    }
    document.addEventListener('visibilitychange', turn)
    if (document.hidden) {
      own.current ??= document.title
      pending = setTimeout(write, Math.max(0, 2_000 - (Date.now() - last.current)))
    }
    return () => {
      clearTimeout(pending)
      document.removeEventListener('visibilitychange', turn)
    }
  }, [text])
  // leaving the page while its tab is in the background: the price does not stay behind
  useEffect(
    () => () => {
      if (own.current !== null) document.title = own.current
    },
    [],
  )
}
