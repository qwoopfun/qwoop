'use client'

import { useEffect, useState } from 'react'
import { QUICKBUY_DEFAULT, QUICKBUY_KEY } from '@/lib/coins'

/** The quick buy amount, kept in this browser between visits. */
export function useQuickBuy(): [string, (v: string) => void] {
  const [v, setV] = useState(QUICKBUY_DEFAULT)
  useEffect(() => {
    try {
      const j = JSON.parse(localStorage.getItem(QUICKBUY_KEY) ?? 'null') as { algo?: unknown } | null
      if (j && typeof j.algo === 'string') setV(j.algo)
    } catch {
      // private mode or a broken value: keep the default
    }
  }, [])
  const save = (x: string) => {
    setV(x)
    try {
      localStorage.setItem(QUICKBUY_KEY, JSON.stringify({ algo: x }))
    } catch {
      // storage full or blocked: the amount still works for this visit
    }
  }
  return [v, save]
}

export function Bolt() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden fill="currentColor">
      <path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12L13 2Z" />
    </svg>
  )
}
