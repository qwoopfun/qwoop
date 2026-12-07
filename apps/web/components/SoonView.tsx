'use client'

import { cidOfUrl, cleanLabel, reservedMatch } from '@qwoop/market'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '@/lib/api'
import { fmtAlgo, shortAddress } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { type Scheduled, countdown, launchBody, scheduled, whenText } from '@/lib/scheduled'
import { useSession } from '@/lib/useSession'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useWalletPreload } from '@/lib/wallet'
import { REL, anchors } from './TokenLinks'
import { TokenImage } from './TokenImage'
import { ConnectButton, useIsFalcon } from './Wallet'

const POLL_MS = 5_000

/**
 * A scheduled launch's countdown page (/soon/<id>). Anyone sees the token, the time and the share
 * buttons; the wallet that scheduled it gets "Launch now" and "Cancel". Once the launch is indexed,
 * the page moves on to the token, where the Window is open.
 */
export function SoonView({ id }: { id: string }) {
  const router = useRouter()
  const tx = useTx()
  useWalletPreload()
  const falcon = useIsFalcon()
  const session = useSession()
  const [s, setS] = useState<Scheduled | null>(null)
  const [error, setError] = useState<string | null>(null)
  // the server's clock minus ours: the countdown follows the API's time, not a wrong phone clock
  const skew = useRef(0)
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)
  const [cancel, setCancel] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      try {
        const r = await scheduled.get(id)
        if (!live) return
        skew.current = r.now - Date.now()
        setS(r.scheduled)
        setError(null)
        if (r.scheduled.launch) return router.replace(`/t/${r.scheduled.launch.assetId}`)
        if (r.scheduled.status !== 'waiting') return
      } catch (e) {
        if (!live) return
        if (e instanceof ApiError && e.status === 404) return setError('gone')
        setError('api')
      }
      if (live && document.visibilityState === 'visible') timer = setTimeout(() => void tick(), POLL_MS)
      else if (live) timer = setTimeout(() => void tick(), POLL_MS * 6)
    }
    void tick()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [id, router])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  if (error === 'gone') return <p className="empty">This scheduled launch does not exist.</p>
  if (!s) return <p className="empty">{error ? "Can't reach the Qwoop API right now. Retrying…" : 'Loading…'}</p>

  const at = now + skew.current
  const left = s.startsAt - at
  const when = whenText(s.startsAt)
  const mine = !!tx.address && tx.address === s.creator
  const name = cleanLabel(s.name)
  const ticker = cleanLabel(s.ticker)
  const clash = reservedMatch(s.ticker, s.name)
  const page = `https://qwoop.fun/soon/${s.id}`
  const text = `$${ticker} launches on @qwoopfun at ${when.utc}. The Window lasts ~28 s and everyone in it gets the same price.`
  const links = anchors(s.links)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const sent = tx.phase === 'done'
  const buy = Number(s.creatorBuy) / 1e6

  const copy = () => {
    void navigator.clipboard?.writeText(page).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1_500)
    })
  }

  const launch = async () => {
    if (!mine || busy || sent || s.status !== 'waiting') return
    const set = Object.fromEntries(Object.entries(s.links).filter((e): e is [string, string] => e[1] !== null))
    const r = await tx.run('launch', () => launchBody({ name: s.name, ticker: s.ticker, url: s.url, creatorBuy: s.creatorBuy, thesis: s.thesis, links: set }, falcon))
    if (r?.result) router.push(`/t/${r.result}?launched=1`)
  }

  const drop = async () => {
    if (!mine || cancel.busy) return
    if (!window.confirm('Cancel this scheduled launch? The countdown page will say it was cancelled.')) return
    setCancel({ busy: true, error: null })
    try {
      if (!session.address && !(await session.signIn())) throw new Error(session.error ?? 'Sign in with your wallet to cancel (no transaction).')
      await scheduled.cancel(s.id)
      setS({ ...s, status: 'cancelled' })
      setCancel({ busy: false, error: null })
    } catch (e) {
      setCancel({ busy: false, error: (e as Error).message })
    }
  }

  return (
    <div className="soon">
      <div className="panel soon-card">
        <div className="soon-head">
          <TokenImage t={{ hue: hueOf(s.id), ticker, name, imageCid: cidOfUrl(s.url) }} size={88} />
          <div className="soon-id">
            <span className="soon-tag">{s.status === 'waiting' ? (left > 0 ? 'Scheduled launch' : 'Launching now') : s.status === 'cancelled' ? 'Cancelled' : 'Not launched'}</span>
            <h1>
              {name} <span className="soon-tick">${ticker}</span>
            </h1>
            {links.length > 0 && (
              <span className="tlinks">
                {links.map((a) => (
                  <a key={a.key} className="tlink" href={a.href} target="_blank" rel={REL} title={a.label} aria-label={a.label}>
                    {a.icon}
                  </a>
                ))}
              </span>
            )}
          </div>
        </div>
        {clash && <p className="fine warn-note">Not the official {clash.ticker}. Anyone can launch any name on Qwoop.</p>}
        {s.thesis && <p className="soon-thesis">{s.thesis}</p>}

        {s.status === 'waiting' && (
          <div className="soon-clock" aria-live="off">
            <b>{left > 0 ? countdown(left) : 'now'}</b>
            <span>
              {when.local} · {when.utc}
            </span>
          </div>
        )}
        {s.status === 'waiting' && left <= 0 && !mine && <p className="fine up">It is time: the page opens the token as soon as the creator launches it.</p>}
        {s.status === 'missed' && <p className="fine">The creator did not launch it within 6 hours of the time.</p>}
        {s.status === 'cancelled' && <p className="fine">The creator cancelled this launch.</p>}

        {s.status === 'waiting' && (
          <div className="soon-share">
            <a className="btn btn-sm share-x" href={`https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(page)}`} target="_blank" rel="noopener noreferrer">
              Share on X
            </a>
            <a className="btn btn-sm" href={`https://t.me/share/url?url=${encodeURIComponent(page)}&text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">
              Share on Telegram
            </a>
            <button type="button" className="linkish" onClick={copy}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        )}
        <p className="fine">
          At launch: 1,000,000,000 tokens, then the Window for 10 blocks (~28 s), where every deposit gets the same price, then the bonding curve and Tinyman v2 with the liquidity locked forever. Scheduled by{' '}
          <Link href={`/u/${s.creator}`}>{shortAddress(s.creator)}</Link>
          {buy > 0 ? `, with a first buy of ${fmtAlgo(buy)} ALGO` : ''}. Read the <Link href="/risks">risks</Link>.
        </p>
      </div>

      {s.status === 'waiting' && (
        <div className="panel soon-creator">
          {mine ? (
            <>
              <p className="fine">
                {left > 5 * 60_000
                  ? 'You scheduled this. Launch it from here at the time: people are counting down to it, and the Window opens the moment your launch confirms.'
                  : 'It is time. Your wallet signs the launch; the Window opens as soon as it confirms.'}
              </p>
              <button type="button" className="btn btn-brand wide" disabled={busy || sent} onClick={() => void launch()}>
                {busy ? PHASE_LABEL[tx.phase] : sent ? 'Launched' : left > 0 ? `Launch now (${countdown(left)} early)` : 'Launch now'}
              </button>
              <p className="fine">~{fmtAlgo(10.2 + buy)} ALGO from your wallet: the 10 ALGO launch fee, ~0.2 ALGO of chain deposits{buy > 0 ? ' and your first buy' : ''}. The network fee is on Qwoop.</p>
              {sent && tx.result && !tx.result.result && <p className="fine up">Sent. The token appears as soon as its block is in. Do not launch it again.</p>}
              {tx.phase === 'error' && tx.error && (
                <p className="fine dn" role="alert">
                  {tx.error}
                </p>
              )}
              <button type="button" className="linkish" disabled={cancel.busy} onClick={() => void drop()}>
                {cancel.busy ? 'Cancelling…' : 'Cancel this launch'}
              </button>
              {cancel.error && (
                <p className="fine dn" role="alert">
                  {cancel.error}
                </p>
              )}
            </>
          ) : tx.address ? (
            <p className="fine">Only the wallet that scheduled it can launch it. Come back at the time: this page opens the token by itself.</p>
          ) : (
            <>
              <p className="fine">Scheduled this one? Connect the wallet you used to launch it from here.</p>
              <ConnectButton label="Connect a wallet" />
            </>
          )}
        </div>
      )}
    </div>
  )
}
