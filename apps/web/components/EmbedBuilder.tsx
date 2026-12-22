'use client'

import { useEffect, useMemo, useState } from 'react'
import { type EmbedOptions, embedSnippet } from '@/lib/embed'
import { isRefCode } from '@/lib/referral'
import Link from 'next/link'

/** The asset id in what was pasted: an id, or a link that ends in one (qwoop.fun, vestige.fi, an explorer). */
export const assetIn = (s: string): string | null => /(?:^|\/)([1-9]\d{0,19})(?:[/?#].*)?$/.exec(s.trim())?.[1] ?? null

/** Builds the card's HTML: pick the token, the look and (optionally) the referral code, copy one line. */
export function EmbedBuilder() {
  const [input, setInput] = useState('31566704')
  const [asset, setAsset] = useState('31566704')
  const [o, setO] = useState<EmbedOptions>({ theme: 'dark', view: 'card', ref: null })
  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const id = assetIn(new URLSearchParams(window.location.search).get('asset') ?? '')
    if (id !== null) {
      setInput(id)
      setAsset(id)
    }
  }, [])
  const found = assetIn(input)
  // the preview follows the typing once it stops
  useEffect(() => {
    if (found === null) return
    const t = setTimeout(() => setAsset(found), 500)
    return () => clearTimeout(t)
  }, [found])
  const ref = code.trim().toLowerCase()
  const refOk = ref === '' || isRefCode(ref)
  const opts = useMemo<EmbedOptions>(() => ({ ...o, ref: isRefCode(ref) ? ref : null }), [o, ref])
  const html = embedSnippet(asset, opts)
  const src = `/embed/${asset}?theme=${o.theme}&view=${o.view}`
  const copy = () =>
    void navigator.clipboard.writeText(html).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2_000)
      },
      () => undefined,
    )
  return (
    <div className="embed-grid">
      <form className="panel embed-form" onSubmit={(e) => e.preventDefault()}>
        <label>
          <span>Token</span>
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Asset ID or a link to the token" autoComplete="off" spellCheck={false} aria-invalid={found === null} />
          <span className={found === null ? 'fine dn' : 'fine'}>{found === null ? 'Paste an asset ID, or a link that ends in one.' : `Asset ${found}`}</span>
        </label>
        <div className="embed-row">
          <div className="seg2" role="group" aria-label="Size">
            {(['card', 'line'] as const).map((v) => (
              <button key={v} type="button" aria-pressed={o.view === v} className={o.view === v ? 'on' : ''} onClick={() => setO({ ...o, view: v })}>
                {v === 'card' ? 'Card' : 'One line'}
              </button>
            ))}
          </div>
          <div className="seg2" role="group" aria-label="Colours">
            {(['dark', 'light'] as const).map((v) => (
              <button key={v} type="button" aria-pressed={o.theme === v} className={o.theme === v ? 'on' : ''} onClick={() => setO({ ...o, theme: v })}>
                {v === 'dark' ? 'Dark' : 'Light'}
              </button>
            ))}
          </div>
        </div>
        <label>
          <span>Your referral code (optional)</span>
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="8 letters, from your referral link" autoComplete="off" spellCheck={false} maxLength={12} aria-invalid={!refOk} />
          <span className={refOk ? 'fine' : 'fine dn'}>
            {refOk ? (
              <>
                Trades that come through your card pay your wallet 20% of the Terminal fee, inside the trade itself. The trader pays no extra fee. <Link href="/referral">Get your code</Link>
              </>
            ) : (
              'A code is 8 letters and digits, like the end of your qwoop.fun/?ref= link.'
            )}
          </span>
        </label>
        <label>
          <span>The HTML</span>
          <textarea readOnly rows={5} value={html} onFocus={(e) => e.target.select()} />
        </label>
        <button type="button" className="btn btn-brand" onClick={copy}>
          {copied ? 'Copied' : 'Copy the HTML'}
        </button>
      </form>
      <section className={`embed-view ${o.theme}`} aria-label="Preview">
        <iframe key={src} src={src} title="Preview of the card" width="100%" height={o.view === 'line' ? 56 : 300} style={{ maxWidth: o.view === 'line' ? 560 : 420 }} sandbox="allow-popups allow-popups-to-escape-sandbox" />
      </section>
    </div>
  )
}
