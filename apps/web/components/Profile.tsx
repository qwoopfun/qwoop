'use client'

import { useWallet } from '@/lib/wallet'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { type AccountSummary, type FollowKind, type Positions, api, micro } from '@/lib/api'
import { type CoinRow, liveCoinRow } from '@/lib/coins'
import type { DemoProfile } from '@/lib/demoProfile'
import { fmtAlgo, shortAddress } from '@/lib/format'
import { LOCKER_ON } from '@/lib/locker'
import { useDisplayName } from '@/lib/names'
import { type CallItem, type Period, social } from '@/lib/social'
import { accountLink } from '@/lib/stats'
import { useSession } from '@/lib/useSession'
import { WalletDot } from './bits'
import { CallCard, type FeedActions } from './CallsFeed'
import { CoinListRow } from './CoinsPanel'
import { PERIODS, signedAlgo } from './LeaderboardPanel'
import { AccountLocks } from './AccountLocks'
import { AccountTrades } from './AccountTrades'
import { FollowList, type FollowListProps } from './FollowList'
import { PositionsTable } from './MyTokens'
import { Name } from './Name'
import { EMPTY_PROFILE, ProfileBio, ProfileEditor, ProfileLinks, bannerSrc, useProfile } from './ProfileEditor'
import { openWallet } from './Wallet'

/** A list that is loading (null), failed, or here. */
type Load<T> = T | null | 'failed'

const NONE: FeedActions = { onLike: null, onFollow: null, onReport: null, onDelete: null }
const PNL_FOOT = 'Profit over the period from indexed trades: sells minus buys, plus what is still held at the last indexed price (est.). Past results say nothing about the future.'
const EST = 'Estimated: holdings valued at the last indexed price. Selling would move the price and pay a fee.'
const OFFLINE = "Can't reach the Qwoop API right now."

const day = (t: number) => new Date(t * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
const count = (n: number | undefined) => (n === undefined ? '…' : n.toLocaleString('en-US'))

function CopyGlyph({ done }: { done: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {done ? <path d="M5 12.5 10 17l9-10" /> : <path d="M9 9h10v10H9zM5 15V5h10" />}
    </svg>
  )
}

/** "Share profile": the phone's share sheet where there is one, else the link to the clipboard. */
function ShareButton({ name }: { name: string }) {
  const [done, setDone] = useState(false)
  const share = async () => {
    const url = window.location.href
    if (typeof navigator.share === 'function' && window.matchMedia('(pointer: coarse)').matches) {
      try {
        await navigator.share({ title: `${name} on Qwoop`, url })
        return
      } catch (e) {
        // closing the share sheet is not a failure; anything else falls back to the clipboard
        if ((e as Error).name === 'AbortError') return
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      setDone(true)
      setTimeout(() => setDone(false), 1_500)
    } catch {
      // no clipboard (an old browser, an insecure page): nothing to do
    }
  }
  return (
    <button type="button" className="btn btn-sm pf-btn" onClick={() => void share()}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
      </svg>
      <span aria-live="polite">{done ? 'Link copied' : 'Share profile'}</span>
    </button>
  )
}

export interface FollowState {
  following: boolean | null
  busy: boolean
  onToggle: (() => void) | null
}

function FollowButton({ name, state, demo }: { name: string; state: FollowState; demo: boolean }) {
  const on = state.following === true
  return (
    <button
      type="button"
      className={`call-follow pf-follow ${on ? 'on' : ''}`}
      aria-pressed={on}
      aria-label={`${on ? 'Following' : 'Follow'} ${name}`}
      disabled={state.onToggle === null || state.busy}
      title={demo ? 'Opens when the app runs on chain' : undefined}
      onClick={() => state.onToggle?.()}
    >
      {on ? 'Following' : 'Follow'}
    </button>
  )
}

function Header({ address, me, follow, demo }: { address: string; me: boolean; follow: FollowState; demo: boolean }) {
  const name = useDisplayName(address)
  const [copied, setCopied] = useState(false)
  const link = accountLink(address)
  const [profile, setProfile] = useProfile(address)
  const [editing, setEditing] = useState(false)
  const banner = bannerSrc(profile)
  return (
    <>
    {banner && <div className="pf-banner" style={{ backgroundImage: `url(${banner})` }} role="img" aria-label="Profile banner" />}
    <header className={`pf-head${banner ? ' with-banner' : ''}`}>
      <span className="pf-av">
        <WalletDot address={address} />
      </span>
      <div className="pf-id">
        <h1>
          <Name address={address} />
        </h1>
        <p className="pf-addr">
          <span className="tnum" title={address}>
            {shortAddress(address)}
          </span>
          <button
            type="button"
            className="pf-icon"
            aria-label={copied ? 'Address copied' : 'Copy address'}
            title="Copy address"
            onClick={() =>
              void navigator.clipboard.writeText(address).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1_500)
              })
            }
          >
            <CopyGlyph done={copied} />
          </button>
          {link && (
            <a className="linkish pf-ext" href={link} target="_blank" rel="noopener noreferrer">
              {link.includes('allo.info') ? 'allo.info' : 'Explorer'} <span aria-hidden>↗</span>
            </a>
          )}
          {me && <span className="badge">You</span>}
        </p>
        <ProfileBio bio={profile?.bio} />
        <ProfileLinks profile={profile} />
      </div>
      <div className="pf-actions">
        {me && !demo && !editing && (
          <button type="button" className="btn btn-sm pf-btn" onClick={() => setEditing(true)}>
            Edit profile
          </button>
        )}
        {me ? (
          <Link href="/me" className="btn btn-sm pf-btn">
            Your tokens
          </Link>
        ) : (
          <FollowButton name={name} state={follow} demo={demo} />
        )}
        <ShareButton name={name} />
      </div>
    </header>
    {editing && (
      <ProfileEditor
        address={address}
        profile={profile ?? EMPTY_PROFILE(address)}
        onSaved={(p, done) => {
          setProfile(p)
          if (done) setEditing(false)
        }}
        onClose={() => setEditing(false)}
      />
    )}
    </>
  )
}

/** A count on the stats row; a button that opens its list when there is one. */
function StatCount({ label, n, onOpen }: { label: string; n: number | undefined; onOpen?: (() => void) | undefined }) {
  if (!onOpen)
    return (
      <div>
        <dt>{label}</dt>
        <dd className="tnum">{count(n)}</dd>
      </div>
    )
  return (
    <div className="pf-stat-btn">
      <dt>
        {/* the whole card is the button (its ::after covers it); dt and dd stay the list's own */}
        <button type="button" onClick={onOpen} aria-haspopup="dialog">
          {label}
        </button>
      </dt>
      <dd className="tnum">{count(n)}</dd>
    </div>
  )
}

function Stats({ summary, period, onPeriod, onFollows }: { summary: Load<AccountSummary>; period: Period; onPeriod: (p: Period) => void; onFollows?: ((k: FollowKind) => void) | undefined }) {
  const s = summary === 'failed' || summary === null ? undefined : summary
  const p = s?.pnl[period] ?? null
  const v = p ? micro(p.profit) : 0
  const long = PERIODS.find((x) => x.id === period)!.long
  return (
    <section className="pf-stats-wrap" aria-label="Stats">
      {summary === 'failed' && (
        <p className="fine dn" role="alert">
          {OFFLINE}
        </p>
      )}
      <dl className="pf-stats">
        <div>
          <dt>Trades</dt>
          <dd className="tnum">{count(s?.trades)}</dd>
        </div>
        <div>
          <dt>Coins launched</dt>
          <dd className="tnum">{count(s?.launches)}</dd>
        </div>
        <div>
          <dt>Calls</dt>
          <dd className="tnum">{count(s?.calls)}</dd>
        </div>
        <StatCount label="Followers" n={s?.followers} onOpen={onFollows && (() => onFollows('followers'))} />
        <StatCount label="Following" n={s?.following} onOpen={onFollows && (() => onFollows('following'))} />
        <div>
          <dt>First seen</dt>
          <dd className="tnum">{s === undefined ? '…' : s.firstSeen === null ? 'not yet' : day(s.firstSeen)}</dd>
        </div>
      </dl>
      <div className="pf-pnl">
        <div className="pf-pnl-top">
          <span className="fine">
            Profit, {long}{' '}
            <abbr className="est" title={EST}>
              est.
            </abbr>
          </span>
          <div className="seg2 seg-sm" role="group" aria-label="Period">
            {PERIODS.map((x) => (
              <button key={x.id} type="button" className={x.id === period ? 'on' : ''} aria-pressed={x.id === period} onClick={() => onPeriod(x.id)}>
                {x.label}
              </button>
            ))}
          </div>
        </div>
        <p className={`pf-pnl-v tnum ${v > 0 ? 'up' : v < 0 ? 'dn' : ''}`}>
          {s === undefined ? '…' : p === null ? <span className="mut">No trades in {long}</span> : (
            <>
              {signedAlgo(p.profit)} <span className="fine">ALGO</span>
              <span className="fine pf-pnl-n">
                {' '}
                · {p.trades} {p.trades === 1 ? 'trade' : 'trades'}
              </span>
            </>
          )}
        </p>
        <p className="fine">{PNL_FOOT}</p>
      </div>
    </section>
  )
}

type Tab = 'positions' | 'trades' | 'calls' | 'coins'

interface ViewProps {
  readonly address: string
  readonly demo: boolean
  readonly now: number
  readonly me: boolean
  readonly summary: Load<AccountSummary>
  readonly positions: Load<Positions>
  readonly calls: Load<CallItem[]>
  readonly hues?: Record<string, readonly [number, number]> | undefined
  readonly coins: Load<CoinRow[]>
  readonly creatorLine?: React.ReactNode
  readonly actions: FeedActions
  readonly follow: FollowState
  readonly onMoreCalls?: (() => void) | undefined
  readonly loadingMore?: boolean
  /** The wallet's trade history (live profiles only: the demo has none). */
  readonly trades?: React.ReactNode
  /** The wallet's token locks (QwoopLocker), under its positions. */
  readonly locks?: React.ReactNode
  /** The Followers and Following lists (live profiles only). */
  readonly followList?: Pick<FollowListProps, 'me' | 'mine' | 'onFollow'>
}

function Status<T>({ v, loading }: { v: Load<T>; loading: string }) {
  if (v === null) return <p className="empty">{loading}</p>
  if (v === 'failed')
    return (
      <p className="empty" role="alert">
        {OFFLINE}
      </p>
    )
  return null
}

/** The profile itself: header, stats, tabs. Pure: data and actions come in as props (demo and live alike). */
export function ProfileView(p: ViewProps) {
  const [tab, setTab] = useState<Tab>('positions')
  const [period, setPeriod] = useState<Period>('all')
  const [follows, setFollows] = useState<FollowKind | null>(null)
  const s = p.summary === null || p.summary === 'failed' ? null : p.summary
  const pos = p.positions === null || p.positions === 'failed' ? null : p.positions
  const tabs: { id: Tab; label: string; n: number | null }[] = [
    { id: 'positions', label: 'Positions', n: pos ? pos.positions.length + pos.windowDeposits.length : null },
    ...(p.trades ? [{ id: 'trades' as const, label: 'Trades', n: s?.trades ?? null }] : []),
    { id: 'calls', label: 'Calls', n: s?.calls ?? (Array.isArray(p.calls) ? p.calls.length : null) },
    { id: 'coins', label: 'Coins launched', n: s?.launches ?? (Array.isArray(p.coins) ? p.coins.length : null) },
  ]
  return (
    <main className="wrap pf">
      <Header address={p.address} me={p.me} follow={p.follow} demo={p.demo} />
      {p.demo && <p className="demo-note">Demo profile, computed from the simulated trades. Nothing here is on chain yet.</p>}
      <Stats summary={p.summary} period={period} onPeriod={setPeriod} onFollows={p.followList ? setFollows : undefined} />
      {p.followList && <FollowList address={p.address} kind={follows} onKind={setFollows} onClose={() => setFollows(null)} {...p.followList} />}
      <div className="pf-tabs" role="tablist" aria-label="Profile">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" id={`pf-tab-${t.id}`} aria-controls="pf-panel" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
            {t.label}
            {t.n !== null && <span className="tab-n tnum">{t.n}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="pf-panel" aria-labelledby={`pf-tab-${tab}`} className="pf-panel">
        {tab === 'positions' && (
          <>
            <Status v={p.positions} loading="Loading positions…" />
            {p.positions !== null && p.positions !== 'failed' &&
              (p.positions.positions.length === 0 && p.positions.windowDeposits.length === 0 ? (
                <p className="empty none" data-glyph="wallet">No Qwoop tokens in this wallet right now.</p>
              ) : (
                <PositionsTable pos={p.positions} />
              ))}
            {p.locks}
          </>
        )}
        {tab === 'trades' && p.trades}
        {tab === 'calls' && (
          <>
            <Status v={p.calls} loading="Loading calls…" />
            {Array.isArray(p.calls) && p.calls.length === 0 && <p className="empty none" data-glyph="calls">No calls from this wallet yet.</p>}
            {Array.isArray(p.calls) && p.calls.length > 0 && (
              <div className="calls-list pf-calls">
                {p.calls.map((c) => (
                  <CallCard key={c.id} call={c} hue={p.hues?.[c.launch.assetId]} now={p.now} actions={p.actions} demo={p.demo} />
                ))}
              </div>
            )}
            {p.onMoreCalls && (
              <button type="button" className="btn calls-more" onClick={p.onMoreCalls} disabled={p.loadingMore}>
                {p.loadingMore ? 'Loading…' : 'Show more'}
              </button>
            )}
            <p className="fine calls-foot">Calls are the writers&apos; own words, not advice. Positions are read from indexed trades.</p>
          </>
        )}
        {tab === 'coins' && (
          <>
            {p.creatorLine}
            <Status v={p.coins} loading="Loading coins…" />
            {Array.isArray(p.coins) && p.coins.length === 0 && <p className="empty none" data-glyph="coins">This wallet has not launched a coin.</p>}
            {Array.isArray(p.coins) && p.coins.length > 0 && (
              <div className="cp-list pf-coins">
                {p.coins.map((r) => (
                  <CoinListRow key={r.t.asset} r={r} now={p.now} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  )
}

function CreatorLine({ earned, graduated, launches }: { earned: number; graduated: number; launches: number }) {
  if (launches === 0) return null
  return (
    <p className="pf-creator fine">
      Creator fees earned: <b className="tnum">{fmtAlgo(earned)} ALGO</b> · Graduated: <b className="tnum">{graduated}</b> of {launches}
    </p>
  )
}

/** The profile on the demo data: every action off. */
export function DemoProfileView({ address, data, now }: { address: string; data: DemoProfile; now: number }) {
  return (
    <ProfileView
      address={address}
      demo
      now={now}
      me={false}
      summary={data.summary}
      positions={data.positions}
      calls={data.calls}
      hues={data.hues}
      coins={data.coins}
      creatorLine={<CreatorLine earned={data.creatorEarned} graduated={data.summary.graduated} launches={data.summary.launches} />}
      actions={NONE}
      follow={{ following: false, busy: false, onToggle: null }}
    />
  )
}

/** The profile on the API: the summary, positions, calls and launches, each read once on open. */
export function LiveProfile({ address }: { address: string }) {
  const { activeAddress } = useWallet()
  const session = useSession()
  const signedIn = session.address
  const [summary, setSummary] = useState<Load<AccountSummary>>(null)
  const [positions, setPositions] = useState<Load<Positions>>(null)
  const [calls, setCalls] = useState<Load<CallItem[]>>(null)
  const [next, setNext] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [coins, setCoins] = useState<Load<CoinRow[]>>(null)
  const [creator, setCreator] = useState<{ earned: number; graduated: number; launches: number } | null>(null)
  const [following, setFollowing] = useState<boolean | null>(null)
  const [mine, setMine] = useState<ReadonlySet<string> | null>(null)
  const [busy, setBusy] = useState(false)
  const [now] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    let alive = true
    const ok =
      <T,>(set: (v: Load<T>) => void) =>
      (v: T) =>
        alive && set(v)
    const fail = (set: (v: 'failed') => void) => () => alive && set('failed')
    api.profile(address).then(ok(setSummary), fail(setSummary))
    api.positions(address).then(ok(setPositions), fail(setPositions))
    Promise.all([api.creator(address), api.status().catch(() => null)])
      .then(([c, st]) => {
        if (!alive) return
        const round = st?.indexedRound != null ? BigInt(st.indexedRound) : null
        setCoins(c.launches.map((l) => liveCoinRow(l, round)))
        setCreator({ earned: micro(c.feesEarned), graduated: c.graduated, launches: c.launches.length })
      })
      .catch(fail(setCoins))
    return () => {
      alive = false
    }
  }, [address])

  // the calls carry "liked" and "following" for the signed-in reader: read again when that changes
  useEffect(() => {
    let alive = true
    social
      .calls({ tab: 'all', author: address })
      .then((r) => {
        if (!alive) return
        setCalls(r.calls)
        setNext(r.next)
      })
      .catch(() => alive && setCalls((c) => (Array.isArray(c) ? c : 'failed')))
    return () => {
      alive = false
    }
  }, [address, signedIn])

  // whether the signed-in wallet follows this one (the API's own list, at most 1,000)
  useEffect(() => {
    if (!signedIn) {
      setFollowing(null)
      setMine(null)
      return
    }
    let alive = true
    social
      .following()
      .then((r) => {
        if (!alive) return
        setFollowing(r.following.includes(address))
        setMine(new Set(r.following))
      })
      .catch(() => alive && setFollowing(null))
    return () => {
      alive = false
    }
  }, [signedIn, address])

  const needSession = useCallback(async (): Promise<boolean> => {
    if (signedIn) return true
    if (!session.wallet) {
      openWallet()
      return false
    }
    return session.signIn()
  }, [signedIn, session])

  const setFollow = useCallback(
    async (who: string, on: boolean) => {
      if (!(await needSession())) return
      const apply = (v: boolean) => {
        setCalls((list) => (Array.isArray(list) ? list.map((c) => (c.author === who ? { ...c, following: v } : c)) : list))
        setMine((m) => {
          if (!m) return m
          const n = new Set(m)
          if (v) n.add(who)
          else n.delete(who)
          return n
        })
        // on one's own profile, the Following count moves with it
        if (signedIn === address && who !== address) setSummary((s) => (s && s !== 'failed' ? { ...s, following: Math.max(0, s.following + (v ? 1 : -1)) } : s))
        if (who === address) {
          setFollowing(v)
          setSummary((s) => (s && s !== 'failed' ? { ...s, followers: Math.max(0, s.followers + (v ? 1 : -1)) } : s))
        }
      }
      setBusy(true)
      apply(on)
      try {
        await social.follow(who, on)
      } catch {
        apply(!on)
      } finally {
        setBusy(false)
      }
    },
    [needSession, address, signedIn],
  )

  const update = (fn: (c: CallItem) => CallItem) => setCalls((list) => (Array.isArray(list) ? list.map(fn) : list))
  const actions: FeedActions = {
    onLike: (c) =>
      void (async () => {
        if (!(await needSession())) return
        const on = !c.liked
        update((x) => (x.id === c.id ? { ...x, liked: on, likes: x.likes + (on ? 1 : -1) } : x))
        try {
          const r = await social.like(c.id, on)
          update((x) => (x.id === c.id ? { ...x, liked: r.liked, likes: r.likes } : x))
        } catch {
          update((x) => (x.id === c.id ? { ...x, liked: c.liked, likes: c.likes } : x))
        }
      })(),
    onFollow: (who, on) => void setFollow(who, on),
    onReport: async (target, id, reason) => {
      if (!(await needSession())) return false
      try {
        await social.report(target, id, reason)
        return true
      } catch {
        return false
      }
    },
    onDelete: (c) =>
      void social
        .remove(c.id)
        .then(() => setCalls((list) => (Array.isArray(list) ? list.filter((x) => x.id !== c.id) : list)))
        .catch(() => undefined),
  }

  const loadMore = async () => {
    if (!next) return
    setMore(true)
    try {
      const r = await social.calls({ tab: 'all', author: address, cursor: next })
      setCalls((c) => {
        const have = Array.isArray(c) ? c : []
        return [...have, ...r.calls.filter((x) => !have.some((y) => y.id === x.id))]
      })
      setNext(r.next)
    } catch {
      // the button stays: try again
    } finally {
      setMore(false)
    }
  }

  const me = activeAddress === address
  return (
    <ProfileView
      address={address}
      demo={false}
      now={now}
      me={me}
      summary={summary}
      positions={positions}
      calls={calls}
      coins={coins}
      creatorLine={creator ? <CreatorLine {...creator} /> : null}
      actions={actions}
      follow={{ following, busy, onToggle: () => void setFollow(address, following !== true) }}
      onMoreCalls={next ? () => void loadMore() : undefined}
      loadingMore={more}
      trades={<AccountTrades address={address} />}
      locks={LOCKER_ON ? <AccountLocks address={address} me={me} /> : null}
      followList={{ me: signedIn ?? null, mine, onFollow: (who, on) => void setFollow(who, on) }}
    />
  )
}

