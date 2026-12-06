'use client'

import { useWallet, useWalletPreload } from '@/lib/wallet'
import { useEffect, useState } from 'react'
import { type ReferralView, api, micro } from '@/lib/api'
import { shortAddress } from '@/lib/format'
import { REF_LEVELS, forgetRef, refLink } from '@/lib/referral'

const algo = (v: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4, minimumFractionDigits: 0 }).format(v)

/** The connected wallet's referral link, and what its three levels brought in. */
export function Referral() {
  const { activeAddress } = useWallet()
  // the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  const [view, setView] = useState<ReferralView | null>(null)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!activeAddress) return
    setView(null)
    api
      .referrals(activeAddress)
      .then((v) => {
        forgetRef(v.code) // a visitor who opened their own link is not their own referrer
        setView(v)
        setFailed(false)
      })
      .catch(() => setFailed(true))
  }, [activeAddress])

  if (!activeAddress) return <p className="empty">Connect a wallet to get your referral link.</p>
  if (failed && view === null) return <p className="empty">Your referral link could not load. Try again in a moment.</p>
  if (view === null) return <p className="empty">Loading your link…</p>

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
        Share your link. On every swap a trader you brought in makes through the Qwoop Terminal, you get 20% of the 0.5% Qwoop fee, straight to your wallet, in the same transaction. When they bring in others, you get 3% of those traders&apos; fee, and 2% one level further. The trader pays the same 0.5% Qwoop fee with or without a link; each share is one more small payment in their group, and its network fee is covered by Qwoop on most trades. A trader stays with the first link they traded through, for good; a link opened in a browser is kept there for 30 days. Shares worth under about 0.002 ALGO, or due to a wallet holding under 0.1 ALGO, go to the $QWOOP buyback instead.
      </p>
    </section>
  )
}
