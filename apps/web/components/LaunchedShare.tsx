'use client'

import { cleanLabel } from '@qwoop/market'
import { useEffect, useState } from 'react'
import { useWallet } from '@/lib/wallet'

/**
 * Right after a launch (the form sends the creator to /t/<asset>?launched=1): the Window is open for
 * ~28 s and the people who hear of it now are the ones who get in, so the creator gets the share
 * buttons first. Shown only to the wallet that launched it; gone once closed or when the Window ends.
 */
export function LaunchedShare({ asset, ticker, creator, windowOpen }: { asset: string; ticker: string; creator: string; windowOpen: boolean }) {
  const { activeAddress } = useWallet()
  const [on, setOn] = useState(false)
  const [copied, setCopied] = useState(false)
  useEffect(() => setOn(new URLSearchParams(window.location.search).get('launched') === '1'), [])
  if (!on || activeAddress !== creator) return null

  const close = () => {
    setOn(false)
    const u = new URL(window.location.href)
    u.searchParams.delete('launched')
    window.history.replaceState(null, '', u.pathname + u.search + u.hash)
  }
  const link = `https://qwoop.fun/t/${asset}`
  const t = cleanLabel(ticker)
  const text = windowOpen ? `$${t} just launched on @qwoopfun. The Window is open for ~28 s, the same price for everyone in it.` : `$${t} is live on @qwoopfun.`
  const copy = () => {
    void navigator.clipboard?.writeText(link).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1_500)
    })
  }
  return (
    <div className="launched-share" role="status">
      <b>{windowOpen ? 'Your token is live. Share it now: the Window is open.' : 'Your token is live. Share it.'}</b>
      <div className="launched-share-row">
        <a className="btn btn-sm share-x" href={`https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`} target="_blank" rel="noopener noreferrer">
          Post on X
        </a>
        <a className="btn btn-sm" href={`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">
          Telegram
        </a>
        <button type="button" className="linkish" onClick={copy}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
        <button type="button" className="linkish launched-close" onClick={close} aria-label="Close">
          Close
        </button>
      </div>
    </div>
  )
}
