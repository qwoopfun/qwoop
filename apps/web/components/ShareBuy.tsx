'use client'

import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { cleanLabel } from '@qwoop/market'

/** How long the panel waits for the indexer to see the buy before it gives up on the card. */
const TRIES = 20
const EVERY_MS = 3_000

/**
 * After a confirmed buy: "Share your buy" opens a post on X with the buy card (qwoop.fun/b/<txid>,
 * drawn from the indexed buy, with the buyer's referral link). The button waits until the indexer has
 * the buy, so X never fetches a card for a trade it does not know yet.
 */
export function ShareBuy({ txid, ticker }: { txid: string; ticker: string }) {
  const [ready, setReady] = useState<'wait' | 'ok' | 'gone'>('wait')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    let live = true
    let n = 0
    setReady('wait')
    const tick = () => {
      if (!live) return
      api
        .buyOfTx(txid)
        .then(() => live && setReady('ok'))
        .catch(() => {
          if (!live) return
          if (++n >= TRIES) setReady('gone')
          else setTimeout(tick, EVERY_MS)
        })
    }
    tick()
    return () => {
      live = false
    }
  }, [txid])

  if (ready === 'gone') return null
  const link = `https://qwoop.fun/b/${txid}`
  const text = `Just bought $${cleanLabel(ticker)} on @qwoopfun`
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`
  const copy = () => {
    void navigator.clipboard?.writeText(link).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1_500)
    })
  }
  return (
    <div className="share-buy">
      {ready === 'wait' ? (
        <span className="fine">Making your buy card…</span>
      ) : (
        <>
          <a className="btn btn-sm share-x" href={intent} target="_blank" rel="noopener noreferrer">
            Share your buy on X
          </a>
          <button type="button" className="linkish" onClick={copy}>
            {copied ? 'Copied' : 'Copy link'}
          </button>
          <span className="fine share-why">The card carries your referral link: you earn a share of the Terminal fee on trades by people who join through it.</span>
        </>
      )}
    </div>
  )
}
