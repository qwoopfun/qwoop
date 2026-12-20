'use client'

import Link from 'next/link'
import { useEffect, useId, useRef, useState } from 'react'
import { type Thesis, micro } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtCompact, fmtPct, fmtTokens } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { useDisplayName } from '@/lib/names'
import { CALL_MAX, type CallItem, type CallPosition, type CallTab } from '@/lib/social'
import { cidOfUrl, demoImage } from '@/lib/image'
import { type LaunchRef, launchKey } from '@/lib/launch'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { TokenImage, WalletDot } from './bits'
import { Name } from './Name'
import { UsdCompact } from './Usd'

/** A call, or an on-chain thesis (a note written in the trade itself), in one time-ordered feed. */
export type FeedItem = { kind: 'call'; call: CallItem; hue?: readonly [number, number] } | { kind: 'thesis'; thesis: Thesis; ticker: string }

export const itemTime = (i: FeedItem) => (i.kind === 'call' ? i.call.time : i.thesis.time)
export const itemKey = (i: FeedItem) => (i.kind === 'call' ? `c:${i.call.id}` : `t:${i.thesis.txid}`)

export interface FeedActions {
  /** null: the action is not available (the demo). */
  onLike: ((c: CallItem) => void) | null
  onFollow: ((address: string, on: boolean) => void) | null
  onReport: ((target: 'post' | 'thesis', id: string, reason: string) => Promise<boolean>) | null
  onDelete: ((c: CallItem) => void) | null
}

const TABS: { id: CallTab; label: string }[] = [
  { id: 'all', label: 'Calls' },
  { id: 'following', label: 'Following' },
  { id: 'top', label: 'Top' },
]

const signed = (v: number, unit = 'ALGO') => `${v > 0 ? '+' : v < 0 ? '-' : ''}${fmtAlgo(Math.abs(v))} ${unit}`
const EST = 'Valued at the last indexed price. Selling would move the price and pay a fee.'

type Tone = 'up' | 'dn' | 'wait' | 'flat'

/**
 * The big number at the top right of the coin slip: how the coin moved since the call (9 Dec: it was the
 * author's profit on the whole position, so an old holder's call of a 1.08x move read "+2,752%"). The
 * author's profit stays in the row below. A call without a market cap at posting falls back to the profit.
 */
function headline(p: CallPosition | null, x: number | null): { text: string; tone: Tone; title?: string } {
  if (p?.reason === 'window_open') return { text: 'Window', tone: 'wait', title: 'Every depositor pays one price when the Window closes' }
  if (x !== null) {
    const tone: Tone = x >= 1.005 ? 'up' : x <= 0.995 ? 'dn' : 'flat'
    return { text: moveText(x), tone, title: 'How the market cap moved since the call was posted' }
  }
  if (p && p.profitBps !== null) return { text: fmtPct(p.profitBps / 100), tone: p.profitBps > 0 ? 'up' : p.profitBps < 0 ? 'dn' : 'flat', title: `The author's profit on their position. ${EST}` }
  return { text: '—', tone: 'flat' }
}

/** A move since the call: a percent under 2x ("+8.0%", "−12%"), a multiple from 2x up ("2.4x"). */
const moveText = (x: number) => (x >= 2 ? fmtX(x) : fmtPct((x - 1) * 100))

/** A call's position in one short label (profit %, "Window", or the market cap multiple): the chart markers and the holders table use it. */
export function callBadge(c: CallItem): { text: string; tone: Tone; title?: string } {
  const called = c.calledMarketCap != null ? Number(c.calledMarketCap) : null
  return headline(c.position, called !== null && called > 0 ? Number(c.marketCap) / called : null)
}

/** The DOM id of a feed item, so the chart's markers can scroll to it. */
export const callDomId = (id: string) => `call-${id}`
export const thesisDomId = (txid: string) => `thesis-${txid}`

const fmtX = (x: number) => `${x >= 10 ? x.toFixed(0) : x >= 1.995 ? x.toFixed(1) : x.toFixed(2)}x`

function Stats({ p, ticker }: { p: CallPosition | null; ticker: string }) {
  if (p === null) {
    return (
      <span className="slip-stat">
        <span className="fine">Position</span>
        <b className="mut">not indexed yet</b>
      </span>
    )
  }
  if (p.reason === 'window_open') {
    return (
      <>
        <span className="slip-stat">
          <span className="fine">Deposited</span>
          <b className="tnum">{fmtAlgo(micro(p.pendingDeposit))} ALGO</b>
        </span>
        <span className="slip-stat r">
          <span className="fine">Profit</span>
          <b className="mut">after the Window</b>
        </span>
      </>
    )
  }
  const tokens = micro(p.tokens)
  const value = micro(p.value)
  const pos =
    p.reason === 'no_indexed_buys' ? `${fmtTokens(tokens)} ${ticker}` : tokens === 0 ? 'sold all' : `${fmtAlgo(value)} ALGO`
  const profit = p.profit === null ? null : micro(p.profit)
  return (
    <>
      <span className="slip-stat">
        <span className="fine">
          Position{' '}
          {p.estimate && tokens > 0 && p.reason === null && (
            <abbr className="est" title={EST}>
              est.
            </abbr>
          )}
        </span>
        <b className="tnum">{pos}</b>
      </span>
      <span className="slip-stat r">
        <span className="fine">Author&apos;s profit</span>
        {profit === null ? (
          <b className="mut" title={p.reason === 'no_indexed_buys' ? 'These tokens arrived by transfer: their cost is not on the indexed trades.' : undefined}>
            {p.reason === 'no_indexed_buys' ? 'cost unknown' : 'no position'}
          </b>
        ) : (
          <b className={`tnum ${profit > 0 ? 'up' : profit < 0 ? 'dn' : ''}`} title={p.profitBps !== null ? `${fmtPct(p.profitBps / 100)} on the author's position. ${EST}` : EST}>
            {signed(profit)}
          </b>
        )}
      </span>
    </>
  )
}

/** "⋯": report, and delete for the writer. Report opens a short form inside the card. */
function Menu({ onReport, onDelete, label }: { onReport: (() => void) | null; onDelete: (() => void) | null; label: string }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // focus moves to the first item, arrows and Tab cycle, Escape closes and focus returns to "⋯"
  const pop = useFocusTrap<HTMLDivElement>(open, { onEscape: () => setOpen(false), arrows: true })
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  if (!onReport && !onDelete) return null
  return (
    <div className="call-menu" ref={box}>
      <button type="button" className="call-dots" aria-haspopup="menu" aria-expanded={open} aria-label={`More for ${label}`} onClick={() => setOpen((v) => !v)}>
        <svg viewBox="0 0 16 16" width="16" aria-hidden>
          <circle cx="3" cy="8" r="1.5" fill="currentColor" />
          <circle cx="8" cy="8" r="1.5" fill="currentColor" />
          <circle cx="13" cy="8" r="1.5" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <div ref={pop} className="call-pop" role="menu" aria-label={`More for ${label}`}>
          {onReport && (
            <button type="button" role="menuitem" onClick={() => (setOpen(false), onReport())}>
              Report
            </button>
          )}
          {onDelete && (
            <button type="button" role="menuitem" className="dn" onClick={() => (setOpen(false), onDelete())}>
              Delete my call
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function ReportForm({ onSend, onClose }: { onSend: (reason: string) => Promise<boolean>; onClose: () => void }) {
  const [reason, setReason] = useState('')
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  const id = useId()
  if (state === 'sent') {
    return (
      <p className="fine call-report" role="status">
        Thanks. A person reads every report; hidden calls stay in the public moderation log.
      </p>
    )
  }
  return (
    <form
      className="call-report"
      onSubmit={(e) => {
        e.preventDefault()
        if (!reason.trim()) return
        setState('sending')
        void onSend(reason.trim()).then((ok) => setState(ok ? 'sent' : 'failed'))
      }}
    >
      <label htmlFor={id} className="fine">
        What is wrong with it?
      </label>
      <textarea id={id} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Spam, a scam link, impersonation…" autoFocus />
      <div className="call-report-bar">
        {state === 'failed' && (
          <span className="fine dn" role="alert">
            Could not send. Sign in and try again.
          </span>
        )}
        <button type="button" className="linkish" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-brand btn-sm" disabled={!reason.trim() || state === 'sending'}>
          {state === 'sending' ? 'Sending…' : 'Send report'}
        </button>
      </div>
    </form>
  )
}

function Head({ address, now, time, children }: { address: string; now: number; time: number; children?: React.ReactNode }) {
  return (
    <header className="call-head">
      <Link prefetch={false} href={`/u/${address}`} className="call-av" tabIndex={-1} aria-hidden>
        <WalletDot address={address} />
      </Link>
      <span className="call-who">
        <b title={address}>
          <Link prefetch={false} href={`/u/${address}`} className="plink">
            <Name address={address} />
          </Link>
        </b>
        <span className="fine">
          <time dateTime={new Date(time * 1000).toISOString()}>{fmtAge(now - time)}</time>
        </span>
      </span>
      {children}
    </header>
  )
}

export function CallCard({ call: c, hue, now, actions, demo, compact = false }: { call: CallItem; hue?: readonly [number, number] | undefined; now: number; actions: FeedActions; demo: boolean; compact?: boolean }) {
  const [reporting, setReporting] = useState(false)
  const name = useDisplayName(c.author)
  const off = demo ? 'Opens when the app runs on chain' : undefined
  const mc = Number(c.marketCap)
  const called = c.calledMarketCap != null ? Number(c.calledMarketCap) : null
  const x = called !== null && called > 0 ? mc / called : null
  const head = headline(c.position, x)
  return (
    <article className={`call ${compact ? 'call-compact' : ''}`} id={callDomId(c.id)}>
      <Head address={c.author} now={now} time={c.time}>
        {compact && (
          <span className={`call-pill ${head.tone}`} title={head.title}>
            {head.text}
          </span>
        )}
        {!c.mine && (
          <button
            type="button"
            className={`call-follow ${c.following ? 'on' : ''}`}
            aria-pressed={c.following === true}
            aria-label={`${c.following ? 'Following' : 'Follow'} ${name}`}
            disabled={actions.onFollow === null}
            title={off}
            onClick={() => actions.onFollow?.(c.author, !c.following)}
          >
            {c.following ? 'Following' : 'Follow'}
          </button>
        )}
        <Menu label={`${name}'s call`} onReport={actions.onReport ? () => setReporting(true) : null} onDelete={c.mine && actions.onDelete ? () => actions.onDelete?.(c) : null} />
      </Head>
      <p className="call-body">{c.body}</p>
      {compact ? (
        <p className="fine call-mc tnum">
          {called !== null ? (
            <>
              Called at <UsdCompact algo={called} unit={false} /> MC <span aria-hidden>→</span> <UsdCompact algo={mc} unit={false} /> now
              {x !== null && Math.abs(x - 1) >= 0.005 && <span className={`slip-x ${x > 1 ? 'up' : x < 1 ? 'dn' : ''}`}>{fmtX(x)}</span>}
            </>
          ) : (
            <>
              {c.position?.reason === 'window_open' ? 'Called in the Window' : 'Called before the first trade'} · <UsdCompact algo={mc} unit={false} /> MC now
            </>
          )}
        </p>
      ) : (
      <Link href={`/t/${c.launch.assetId}`} className={`slip slip-${head.tone}`} aria-label={`${c.launch.name} (${c.launch.ticker}): ${name}'s position`}>
        <span className="slip-top">
          <TokenImage t={{ hue: hue ?? hueOf(c.launch.assetId), ticker: c.launch.ticker, name: c.launch.name, imageCid: c.launch.imageCid ?? cidOfUrl(c.launch.url), ...(hue ? { image: demoImage(c.launch.ticker) } : {}) }} size={40} />
          <span className="slip-id">
            <b>${c.launch.ticker}</b>
            <span>{c.launch.name}</span>
          </span>
          <span className={`slip-big ${head.tone}`} title={head.title}>
            {head.text}
          </span>
        </span>
        <span className="slip-mc">
          {called !== null ? (
            <>
              <span className="fine">Called at</span> <b className="tnum"><UsdCompact algo={called} unit={false} /></b>
              <span className="slip-arrow" aria-hidden>
                →
              </span>
              <b className="tnum"><UsdCompact algo={mc} unit={false} /></b> <span className="fine">MC</span>
            </>
          ) : (
            <>
              <span className="fine">{c.position?.reason === 'window_open' ? 'Called in the Window' : 'Called before the first trade'}</span>
              <span className="slip-arrow" aria-hidden>
                ·
              </span>
              <b className="tnum"><UsdCompact algo={mc} unit={false} /></b> <span className="fine">MC now</span>
            </>
          )}
        </span>
        <span className="slip-stats">
          <Stats p={c.position} ticker={c.launch.ticker} />
        </span>
      </Link>
      )}
      {c.position?.note && <p className="fine call-note">{c.position.note}</p>}
      {reporting && actions.onReport && <ReportForm onSend={(r) => actions.onReport!('post', c.id, r)} onClose={() => setReporting(false)} />}
      <footer className="call-foot">
        <button
          type="button"
          className={`call-like ${c.liked ? 'on' : ''}`}
          aria-pressed={c.liked === true}
          aria-label={`${c.liked ? 'Unlike' : 'Like'} ${name}'s call, ${c.likes} ${c.likes === 1 ? 'like' : 'likes'}`}
          disabled={actions.onLike === null || (c.mine && c.liked !== true)}
          title={off ?? (c.mine ? 'Your own call' : LIKE_HINT)}
          onClick={() => actions.onLike?.(c)}
        >
          <svg viewBox="0 0 24 24" width="16" aria-hidden>
            <path d="M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z" fill={c.liked ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          </svg>
          <span className="tnum">{c.likes}</span>
        </button>
        {!compact && (
          <Link href="/docs#call-rewards" className="fine call-earns" title={LIKE_HINT}>
            author earns from likes
          </Link>
        )}
        {!compact && (
          <Link href={`/t/${c.launch.assetId}`} className="call-trade">
            Trade ${c.launch.ticker} <span aria-hidden>→</span>
          </Link>
        )}
      </footer>
    </article>
  )
}

/** What a like does (call rewards, apps/api/src/callRewards.ts), said where the like is given. */
const LIKE_HINT = "Your first like on a call binds you to its author for this token for 30 days: 15% of the Qwoop fee on your Terminal trades of it goes to them, while they hold it. You pay the same fee either way."

const THESIS_KIND = { launch: 'launched', window: 'in the Window', buy: 'bought', exit: 'sold' } as const

export function ThesisCard({ thesis: t, ticker, now, actions }: { thesis: Thesis; ticker: string; now: number; actions: FeedActions }) {
  const [reporting, setReporting] = useState(false)
  const author = useDisplayName(t.author)
  return (
    <article className="call call-chain" id={thesisDomId(t.txid)}>
      <Head address={t.author} now={now} time={t.time}>
        <span className="badge badge-chain" title="Written in the transaction itself: the amount next to it is proven on chain.">
          <span className="bc-long">on chain, with the trade</span>
          <span className="bc-short">on chain</span>
        </span>
        <Menu label={`${author}'s note`} onReport={actions.onReport ? () => setReporting(true) : null} onDelete={null} />
      </Head>
      <p className="call-body">{t.body}</p>
      <p className="lmeta">
        <span>
          {THESIS_KIND[t.kind]} {t.kind === 'exit' ? `${fmtTokens(micro(t.tokens))} ${ticker}` : `${fmtAlgo(micro(t.algo))} ALGO`}
        </span>
      </p>
      {reporting && actions.onReport && <ReportForm onSend={(r) => actions.onReport!('thesis', t.txid, r)} onClose={() => setReporting(false)} />}
    </article>
  )
}

export interface ComposerProps {
  /** What stands between the reader and posting. */
  gate: 'demo' | 'loading' | 'connect' | 'sign-in' | 'not-holding' | 'ready'
  /** The coins the wallet holds, each named by factory and launch id (launch ids repeat across factories). */
  coins: (LaunchRef & { ticker: string; name: string })[]
  /** The token page: the coin is fixed (null launch in the demo, where nothing is on chain). */
  fixedCoin?: { launch: LaunchRef | null; ticker: string } | undefined
  onConnect?: () => void
  onSignIn?: () => void
  signingIn?: boolean
  signInError?: string | null
  onPost?: (launch: LaunchRef, body: string) => Promise<string | null>
}

export function Composer({ gate, coins, fixedCoin, onConnect, onSignIn, signingIn, signInError, onPost }: ComposerProps) {
  const [text, setText] = useState('')
  const [coin, setCoin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const count = [...text].length
  // the picker's value is the launch key (factory:launch); the post names the launch itself
  const picked = coins.find((c) => launchKey(c) === coin) ?? coins[0] ?? null
  const target: LaunchRef | null = fixedCoin ? fixedCoin.launch : picked
  const ready = gate === 'ready'
  const over = count > CALL_MAX
  const hint =
    gate === 'demo'
      ? 'Posting opens when the app runs on chain.'
      : gate === 'not-holding'
        ? 'Buy first, then post a call.'
        : gate === 'connect'
          ? 'Connect a wallet that holds the coin to post.'
          : gate === 'sign-in'
            ? 'Sign in with your wallet to post. It signs a 0 ALGO note that never goes on chain.'
            : null
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault()
        if (!ready || !onPost || !target || count === 0 || over || busy) return
        setBusy(true)
        setError(null)
        void onPost(target, text).then((err) => {
          setBusy(false)
          if (err) setError(err)
          else setText('')
        })
      }}
    >
      <label htmlFor={id} className="composer-label">
        {fixedCoin ? `Post a call on ${fixedCoin.ticker}` : 'Post a call'}
      </label>
      <textarea
        id={id}
        rows={ready ? 3 : 2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Post a call to your followers…"
        disabled={!ready || busy}
        aria-describedby={`${id}-hint ${id}-count`}
      />
      <div className="composer-bar">
        {ready && !fixedCoin && coins.length > 0 && (
          <select aria-label="Coin this call is about" value={picked ? launchKey(picked) : ''} onChange={(e) => setCoin(e.target.value)}>
            {coins.map((c) => (
              <option key={launchKey(c)} value={launchKey(c)}>
                {c.ticker} · {c.name}
              </option>
            ))}
          </select>
        )}
        <span id={`${id}-count`} className={`composer-count tnum ${over ? 'dn' : count > CALL_MAX - 20 ? 'warn' : ''}`} aria-live={count > CALL_MAX - 20 ? 'polite' : 'off'}>
          {count}/{CALL_MAX}
        </span>
        {gate === 'connect' ? (
          <button type="button" className="btn btn-soft btn-sm" onClick={onConnect}>
            Connect a wallet
          </button>
        ) : gate === 'sign-in' ? (
          <button type="button" className="btn btn-soft btn-sm" onClick={onSignIn} disabled={signingIn}>
            {signingIn ? 'Confirm in your wallet…' : 'Sign in to post'}
          </button>
        ) : (
          <button type="submit" className="btn btn-brand btn-sm" disabled={!ready || busy || count === 0 || over} title={gate === 'not-holding' ? 'Buy first, then post a call.' : undefined}>
            {busy ? 'Posting…' : 'Post'}
          </button>
        )}
      </div>
      <p id={`${id}-hint`} className={`fine composer-hint ${hint ? '' : 'sr-hide'}`}>
        {hint ?? 'Your position on the coin shows next to your call, read from the chain.'}
      </p>
      {(error || signInError) && (
        <p className="fine dn" role="alert">
          {error ?? signInError}
        </p>
      )}
    </form>
  )
}

interface ViewProps {
  readonly items: readonly FeedItem[] | null
  readonly tab: CallTab
  readonly onTab: (t: CallTab) => void
  readonly composer: React.ReactNode
  readonly now: number
  readonly demo: boolean
  readonly actions: FeedActions
  readonly notice?: React.ReactNode
  readonly empty: string
  readonly onMore?: (() => void) | undefined
  readonly loadingMore?: boolean
  /** The token page shows a heading next to the tabs; the home panel has its own header. */
  readonly heading?: string
  readonly tabsLabel?: string
  /** The token page: smaller cards (the coin is the page's own, so no coin slip and no "Trade" link). */
  readonly compact?: boolean
}

export function CallTabs({ tab, onTab, label = 'Calls feed' }: { tab: CallTab; onTab: (t: CallTab) => void; label?: string | undefined }) {
  return (
    <div className="ptabs" role="group" aria-label={label}>
      {TABS.map((t) => (
        <button key={t.id} type="button" className={t.id === tab ? 'on' : ''} aria-pressed={t.id === tab} onClick={() => onTab(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  )
}

/** The feed itself: composer, items, the footer line. Pure: data and actions come in as props. */
export function CallsFeedView({ items, tab, onTab, composer, now, demo, actions, notice, empty, onMore, loadingMore, heading, tabsLabel, compact = false }: ViewProps) {
  return (
    <div className={`calls ${compact ? 'calls-compact' : ''}`}>
      <div className={`calls-head ${heading ? '' : 'bare'}`}>
        {heading && <h2>{heading}</h2>}
        <CallTabs tab={tab} onTab={onTab} label={tabsLabel} />
      </div>
      {demo && <p className="demo-note">Demo calls: made-up writers, positions from the simulated trades.</p>}
      {composer}
      {notice}
      {items !== null && items.length === 0 && !notice && <p className="empty none" data-glyph="calls">{empty}</p>}
      <div className="calls-list">
        {(items ?? []).map((i) =>
          i.kind === 'call' ? <CallCard key={itemKey(i)} call={i.call} hue={i.hue} now={now} actions={actions} demo={demo} compact={compact} /> : <ThesisCard key={itemKey(i)} thesis={i.thesis} ticker={i.ticker} now={now} actions={actions} />,
        )}
      </div>
      {onMore && (
        <button type="button" className="btn calls-more" onClick={onMore} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Show more'}
        </button>
      )}
      <p className="fine calls-foot">Calls are the writers&apos; own words, not advice. Positions are read from indexed trades; anyone can report a call.</p>
    </div>
  )
}
