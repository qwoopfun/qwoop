'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { explorerTx, fmtPrice } from '@/lib/format'
import { type TxEvent, onTx, txLabel } from '@/lib/txEvents'
import { confirmed } from '@/lib/haptics'
import { chime } from '@/lib/prefs'

/** How long a confirmed transaction stays on screen; an error stays until dismissed. */
const DONE_MS = 8_000
/** Algorand's finality, shown as the bar's length while the group is in flight. */
const FINALITY_MS = 2_800

/**
 * The one transaction toast of the site (Neon's 10/10 plan, D2): every useTx() run, wherever it was
 * started, walks it through three steps: the wallet asks ("Confirm in your wallet"), the group is on
 * its way ("Confirming on Algorand", a thin bar the length of a block), then done with the block and
 * a link to the transaction, or the error in words a trader can act on. Bottom left on desktop, above
 * the tab bar on phones; one at a time, the newest run wins.
 */
export function TxToast() {
  const [ev, setEv] = useState<TxEvent | null>(null)
  const newest = useRef(0)

  useEffect(
    () =>
      onTx((e) => {
        if (e.id < newest.current) return
        newest.current = e.id
        setEv(e.phase === 'idle' ? null : e)
      }),
    [],
  )

  // a confirmed trade: a short double pulse on phones that vibrate (once per transaction)
  const buzzed = useRef(-1)
  useEffect(() => {
    if (ev?.phase === 'done' && ev.confirmed && buzzed.current !== ev.id) {
      buzzed.current = ev.id
      confirmed()
      chime()
    }
  }, [ev])

  useEffect(() => {
    if (ev?.phase !== 'done') return
    const t = setTimeout(() => setEv(null), DONE_MS)
    return () => clearTimeout(t)
  }, [ev])

  if (ev === null) return null
  const busy = ev.phase === 'building' || ev.phase === 'signing' || ev.phase === 'sending'
  const title = ev.meta?.title ?? txLabel(ev.method)
  const fee = ev.feeMicro != null ? Number(ev.feeMicro) / 1e6 : null
  const tone = ev.phase === 'error' ? 'is-err' : ev.phase === 'done' ? 'is-ok' : ''

  return (
    <div className={`txt ${tone}`} role="status" aria-live="polite" data-phase={ev.phase}>
      <span className="txt-mark" aria-hidden="true">
        {ev.phase === 'done' ? '✓' : ev.phase === 'error' ? '!' : <i className="txt-spin" />}
      </span>
      <div className="txt-body">
        <b className="txt-title">{title}</b>
        <span className="txt-line">
          {ev.phase === 'building' && 'Checking on chain…'}
          {ev.phase === 'signing' && (
            <>
              Confirm in your wallet
              {fee !== null && fee > 0 && <span className="txt-dim"> · Qwoop fee {fmtPrice(fee)} ALGO{ev.feeDiscount ? ' (discounted)' : ''}</span>}
            </>
          )}
          {ev.phase === 'sending' && 'Confirming on Algorand (~2.8 s)'}
          {ev.phase === 'done' && (
            <>
              {ev.confirmed ? `Confirmed in block ${ev.round ?? ''}` : 'Sent, waiting for the block'}
              {ev.sponsored && <span className="txt-dim"> · 0 ALGO network fee</span>}
              {ev.txid && (
                <>
                  {' · '}
                  <a href={explorerTx(ev.txid)} target="_blank" rel="noreferrer">
                    Tx ↗
                  </a>
                </>
              )}
              {ev.meta?.href && (
                <>
                  {' · '}
                  <Link href={ev.meta.href}>{ev.meta.hrefLabel ?? 'Open'}</Link>
                </>
              )}
            </>
          )}
          {ev.phase === 'error' && ev.error}
        </span>
      </div>
      {!busy && (
        <button type="button" className="txt-x" onClick={() => setEv(null)} aria-label="Dismiss">
          ×
        </button>
      )}
      {ev.phase === 'sending' && <i className="txt-bar" style={{ animationDuration: `${FINALITY_MS}ms` }} aria-hidden="true" />}
    </div>
  )
}
