'use client'

import { useWallet, useWalletPreload } from '@/lib/wallet'
import { useSession } from '@/lib/useSession'
import { useEffect, useState } from 'react'
import { type ReferralView, api, micro } from '@/lib/api'
import { shortAddress } from '@/lib/format'
import { REF_LEVELS, forgetRef, refLink } from '@/lib/referral'
import { ConnectButton } from './Wallet'

// the post a sharer starts from (X and Telegram add the link after it); no promise of any return
const SHARE_TEXT =
  'I trade on @qwoopfun, the launchpad and terminal on Algorand. Every launch opens with a Window where everyone gets the same price, and the network fee is on them on most trades.'

/** Banners anyone can post with their link (docs/design/social/referral/ref-kit.mjs renders them into public/kit). */
const KIT = [
  { slug: 'launch', alt: 'Launch and trade, made fun' },
  { slug: 'window', alt: 'The Window: every launch starts with one price for all' },
  { slug: 'gas', alt: 'Gas on us on most trades' },
]

export function RefKit() {
  return (
    <section className="panel ref-kit" aria-labelledby="kit-title">
      <div className="panel-head">
        <h2 id="kit-title">Banners to post</h2>
        <span className="tag">16:9 and 1:1</span>
      </div>
      <p className="fine">Post one with your link. 16:9 fits X and Telegram, 1:1 fits Instagram and the rest.</p>
      <ul className="kit-grid">
        {KIT.map((k) => (
          <li key={k.slug}>
            {/* eslint-disable-next-line @next/next/no-img-element -- a 480 px WebP thumbnail made with the kit; no optimizer needed */}
            <img src={`/kit/qwoop-${k.slug}-16x9-thumb.webp`} alt={k.alt} width={480} height={270} loading="lazy" decoding="async" />
            <span className="kit-dl">
              <a href={`/kit/qwoop-${k.slug}-16x9.png`} download>
                16:9
              </a>
              <a href={`/kit/qwoop-${k.slug}-1x1.png`} download>
                1:1
              </a>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

const algo = (v: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4, minimumFractionDigits: 0 }).format(v)

/** The connected wallet's referral link, and what its three levels brought in. */
export function Referral() {
  const { activeAddress } = useWallet()
  // the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  // a link is made only for the wallet that signed in (the public read never makes one)
  const session = useSession()
  const [view, setView] = useState<ReferralView | null>(null)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!activeAddress) return
    setView(null)
    api
      .referrals(activeAddress)
      .then((v) => {
        if (v.code !== null) forgetRef(v.code) // a visitor who opened their own link is not their own referrer
        setView(v)
        setFailed(false)
      })
      .catch(() => setFailed(true))
  }, [activeAddress])

  // no link yet and this wallet signed in: make it
  const signedIn = session.address !== null && session.address === activeAddress
  const needsCode = view !== null && view.code === null && view.address === activeAddress
  useEffect(() => {
    if (!needsCode || !signedIn) return
    let alive = true
    api
      .myReferralCode()
      .then((r) => {
        if (!alive || r.address !== activeAddress) return
        forgetRef(r.code)
        setView((v) => (v !== null && v.address === r.address ? { ...v, code: r.code } : v))
      })
      .catch(() => alive && setFailed(true))
    return () => {
      alive = false
    }
  }, [needsCode, signedIn, activeAddress])

  if (!activeAddress)
    return (
      <div className="empty none" data-glyph="tree">
        <p>Connect a wallet to get your referral link.</p>
        <ConnectButton />
      </div>
    )
  if (failed && (view === null || view.code === null)) return <p className="empty">Your referral link could not load. Try again in a moment.</p>
  if (view === null) return <p className="empty">Loading your link…</p>
  if (view.code === null) {
    if (signedIn) return <p className="empty">Making your link…</p>
    return (
      <div className="empty">
        <p>Sign in with your wallet to get your referral link (no transaction).</p>
        <button className="btn btn-brand" onClick={() => void session.signIn()} disabled={session.busy || !session.loaded}>
          {session.busy ? 'Check your wallet…' : 'Sign in'}
        </button>
        {session.error && <p className="fine">{session.error}</p>}
      </div>
    )
  }

  const link = refLink(view.code)
  const copy = () => {
    void navigator.clipboard?.writeText(link).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1_500)
    })
  }

  return (
    <section className="panel cashback" aria-labelledby="ref-title">
      <div className="panel-head">
        <h2 id="ref-title">Your referral link</h2>
        <span className="tag">3 levels</span>
      </div>

      <div className="ref-link">
        <code className="tnum">{link}</code>
        <button className="btn btn-brand" onClick={copy}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
      </div>

      <div className="ref-share">
        <a className="btn" href={`https://x.com/intent/post?text=${encodeURIComponent(SHARE_TEXT)}&url=${encodeURIComponent(link)}`} target="_blank" rel="noopener noreferrer">
          Post on X
        </a>
        <a className="btn" href={`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(SHARE_TEXT)}`} target="_blank" rel="noopener noreferrer">
          Share on Telegram
        </a>
      </div>

      <div className="cb-main">
        <div>
          <p className="cb-label">Earned so far</p>
          <p className="cb-amount tnum">
            {algo(micro(view.earnedMicro))} <span>ALGO</span>
          </p>
        </div>
      </div>

      <ul className="cb-weeks">
        {view.levels.map((l) => {
          const meta = REF_LEVELS[l.level - 1]!
          return (
            <li key={l.level}>
              <span>
                Level {l.level} · {meta.pct}% · {meta.who}: <b className="tnum">{l.traders}</b>
              </span>
              <span className="tnum">+{algo(micro(l.earnedMicro))} ALGO</span>
            </li>
          )
        })}
      </ul>

      {view.recent.length > 0 && (
        <ul className="cb-weeks">
          {view.recent.slice(0, 8).map((r) => (
            <li key={`${r.txid}-${r.level}`}>
              <span>
                L{r.level} · {shortAddress(r.trader)}
              </span>
              <span className="tnum">+{algo(micro(r.amountMicro))} ALGO</span>
            </li>
          ))}
        </ul>
      )}

      <p className="fine cb-rules">
        Share your link. On every swap a trader you brought in makes through the Qwoop Terminal, you get 20% of the 1% Qwoop fee, straight to your wallet, in the same transaction. When they bring in others, you get 3% of those traders&apos; fee, and 2% one level further. The trader pays the same 1% Qwoop fee with or without a link; each share is one more small payment in their group, and its network fee is covered by Qwoop on most trades. A trader stays with the first link they traded through, for good; a link opened in a browser is kept there for 30 days. Shares worth under about 0.002 ALGO, or due to a wallet holding under 0.1 ALGO, stay in the Qwoop fee instead.
      </p>
    </section>
  )
}
