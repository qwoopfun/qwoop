'use client'

import { useEffect, useRef } from 'react'
import { fmtPrice } from './format'

/**
 * The tab shows the price (D3): "0.000572 · QWOOP · Qwoop", for a trader with ten tabs open. Written
 * at most every 2 s; the page's own title comes back when the page goes.
 */
export function useLiveTitle(price: number | null, ticker: string | null): void {
  const first = useRef<string | null>(null)
  const last = useRef(0)
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    first.current = document.title
    return () => {
      if (pending.current) clearTimeout(pending.current)
      if (first.current !== null) document.title = first.current
    }
  }, [])
  useEffect(() => {
    if (price === null || !Number.isFinite(price) || price <= 0 || !ticker) return
    const text = `${fmtPrice(price)} · ${ticker} · Qwoop`
    const write = () => {
      last.current = Date.now()
      document.title = text
    }
    const left = 2_000 - (Date.now() - last.current)
    if (pending.current) clearTimeout(pending.current)
    if (left <= 0) write()
    else pending.current = setTimeout(write, left)
  }, [price, ticker])
}
