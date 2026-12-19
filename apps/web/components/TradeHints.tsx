'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

const HINT_KEY = 'qwoop:hint:first-trade'

/**
 * One line before a wallet's first trade (D2): what makes a trade here different, said once. Closed
 * with ×, it stays closed on this browser.
 */
export function FirstTradeHint({ where }: { where: 'curve' | 'pool' | 'window' }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    try {
      setOpen(localStorage.getItem(HINT_KEY) === null)
    } catch {
      setOpen(false)
    }
  }, [])
  if (!open) return null
  const route = where === 'pool' ? 'Straight to the Tinyman pool' : where === 'window' ? 'Same price for every depositor' : 'Direct on-chain curve'
  const close = () => {
    setOpen(false)
    try {
      localStorage.setItem(HINT_KEY, '1')
    } catch {
      // private mode: it shows again next time, nothing worse
    }
  }
  return (
    <p className="trade-hint">
      <span>0 ALGO network fee on most trades · ~2.8 s to final · {route}</span>
      <button type="button" onClick={close} aria-label="Hide this tip">
        ×
      </button>
    </p>
  )
}

/**
 * A connected wallet with (almost) no ALGO (D2): instead of a buy that can only fail, its address to
 * send ALGO to and the way to get some.
 */
export function NoAlgo({ address }: { address: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    void navigator.clipboard?.writeText(address).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1_500)
      },
      () => undefined,
    )
  return (
    <div className="noalgo" role="status">
      <p>
        <b>Your wallet has no ALGO yet.</b> Send some to your address, or get it with a card or another coin.
      </p>
      <div className="noalgo-act">
        <button type="button" className="btn btn-sm" onClick={copy}>
          <span aria-live="polite">{copied ? 'Copied' : `Copy ${address.slice(0, 6)}…${address.slice(-4)}`}</span>
        </button>
        <Link href="/fund" className="btn btn-sm btn-brand">
          Get ALGO
        </Link>
      </div>
    </div>
  )
}
