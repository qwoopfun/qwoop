'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, type Thesis, api } from '@/lib/api'
import { type LaunchRef, findLaunch, launchKey } from '@/lib/launch'
import { type CallItem, type CallTab, social } from '@/lib/social'
import { useSession } from '@/lib/useSession'
import { CallsFeedView, Composer, type ComposerProps, type FeedActions, type FeedItem, itemTime } from './CallsFeed'
import { openWallet } from './Wallet'

/** The first page refreshes this often while visible (the API caches each answer for a few seconds). */
const REFRESH_MS = 15_000

interface Props {
  /** The token page: only this coin's calls (factory and launch id), merged with its on-chain theses. */
  readonly launch?: LaunchRef
  readonly ticker?: string
  readonly theses?: readonly Thesis[]
  /** The home panel: the header with the tabs is drawn by the panel. */
  readonly variant: 'panel' | 'page'
  /** Hands the loaded calls (newest first, the "Calls" tab) to the page: the token page draws them on the chart and in the holders table. Pass a stable function (a state setter). */
  readonly onCalls?: (calls: readonly CallItem[]) => void
}

export function LiveCalls({ launch: launchProp, ticker, theses, variant, onCalls }: Props) {
  // the parent may build a new object each render: keep one per launch, so the loads do not loop
  const key = launchProp ? launchKey(launchProp) : null
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const launch = useMemo(() => launchProp, [key])
  const session = useSession()
  const me = session.address
  const [tab, setTab] = useState<CallTab>('all')
  const [calls, setCalls] = useState<CallItem[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const [held, setHeld] = useState<(LaunchRef & { ticker: string; name: string })[] | null>(null)
  const paged = useRef(false)

  const load = useCallback(async () => {
    if (document.visibilityState !== 'visible' || paged.current) return
    if (tab === 'following' && !me) {
      setCalls([])
      setNext(null)
      return
    }
    try {
      const r = await social.calls({ tab, ...(launch ? { launch } : {}) })
      setCalls(r.calls)
      setNext(r.next)
      setFailed(false)
      setNow(Math.floor(Date.now() / 1000))
    } catch {
      setFailed(true)
    }
  }, [tab, launch, me])

  useEffect(() => {
    paged.current = false
    setCalls(null)
    void load()
    const t = setInterval(() => void load(), REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [load])

  // what the signed-in wallet holds: the coins it may post about
  useEffect(() => {
    if (!me) {
      setHeld(null)
      return
    }
    let alive = true
    api
      .positions(me)
      .then((p) => {
        if (!alive) return
        const coins = p.positions.filter((x) => BigInt(x.inApp) + BigInt(x.wallet) + BigInt(x.locked) > 0n).map((x) => ({ factoryAppId: x.factoryAppId, launchId: x.launchId, ticker: x.ticker, name: x.name }))
        for (const d of p.windowDeposits) if (!findLaunch(coins, d)) coins.push({ factoryAppId: d.factoryAppId, launchId: d.launchId, ticker: d.name.slice(0, 8), name: d.name })
        setHeld(coins)
      })
      .catch(() => alive && setHeld([]))
    return () => {
      alive = false
    }
  }, [me])

  useEffect(() => {
    if (tab === 'all' && calls !== null) onCalls?.(calls)
  }, [calls, tab, onCalls])

  const loadMore = async () => {
    if (!next) return
    setMore(true)
    try {
      const r = await social.calls({ tab, cursor: next, ...(launch ? { launch } : {}) })
      paged.current = true
      setCalls((c) => [...(c ?? []), ...r.calls.filter((x) => !(c ?? []).some((y) => y.id === x.id))])
      setNext(r.next)
    } finally {
      setMore(false)
    }
  }

  const needSession = useCallback(async (): Promise<boolean> => {
    if (me) return true
    if (!session.wallet) {
      openWallet()
      return false
    }
    return session.signIn()
  }, [me, session])

  const update = (fn: (c: CallItem) => CallItem) => setCalls((list) => (list ? list.map(fn) : list))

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
    onFollow: (address, on) =>
      void (async () => {
        if (!(await needSession())) return
        update((x) => (x.author === address ? { ...x, following: on } : x))
        try {
          await social.follow(address, on)
        } catch {
          update((x) => (x.author === address ? { ...x, following: !on } : x))
        }
      })(),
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
        .then(() => setCalls((list) => (list ? list.filter((x) => x.id !== c.id) : list)))
        .catch(() => undefined),
  }

  const holdsHere = launch === undefined ? (held ?? []).length > 0 : findLaunch(held, launch) !== undefined
  const gate: ComposerProps['gate'] = !session.wallet ? 'connect' : !me ? (session.loaded ? 'sign-in' : 'loading') : held === null ? 'loading' : holdsHere ? 'ready' : 'not-holding'

  const composer = (
    <Composer
      gate={gate}
      coins={held ?? []}
      fixedCoin={launch && ticker ? { launch, ticker } : undefined}
      onConnect={openWallet}
      onSignIn={() => void session.signIn()}
      signingIn={session.busy}
      signInError={session.error}
      onPost={async (target, body) => {
        try {
          const r = await social.post(target, body)
          const posted = r.call
          if (posted) setCalls((list) => [posted, ...(list ?? []).filter((x) => x.id !== posted.id)])
          if (tab !== 'all') setTab('all')
          return null
        } catch (e) {
          return e instanceof ApiError ? e.message : 'Could not post. Try again.'
        }
      }}
    />
  )

  // on the token page, the on-chain theses join the newest-first tab
  const items = useMemo<FeedItem[] | null>(() => {
    if (calls === null) return null
    const list: FeedItem[] = calls.map((call) => ({ kind: 'call', call }))
    if (tab === 'all' && theses && ticker) for (const thesis of theses) list.push({ kind: 'thesis', thesis, ticker })
    return tab === 'all' ? list.sort((a, b) => itemTime(b) - itemTime(a)) : list
  }, [calls, tab, theses, ticker])

  const empty =
    tab === 'following'
      ? me
        ? 'Nobody you follow has posted yet. Tap Follow on a call to see that wallet here.'
        : 'Sign in to see calls from the wallets you follow.'
      : tab === 'top'
        ? 'No call got a like in the last 24 hours.'
        : launch
          ? 'No calls on this coin yet. Holders can post the first one.'
          : 'No calls yet. Holders can post the first one.'

  const notice =
    calls === null ? (
      failed ? (
        <p className="empty" role="alert">
          Can&apos;t reach the Qwoop API right now. Retrying…
        </p>
      ) : (
        <p className="empty">Loading calls…</p>
      )
    ) : undefined

  return (
    <CallsFeedView
      items={items}
      tab={tab}
      onTab={setTab}
      composer={composer}
      now={now}
      demo={false}
      actions={actions}
      notice={notice}
      empty={empty}
      onMore={next ? () => void loadMore() : undefined}
      loadingMore={more}
      tabsLabel={launch ? `Calls on ${ticker ?? 'this coin'}` : 'Callouts feed'}
      {...(variant === 'page' ? { heading: 'Calls', compact: true } : {})}
    />
  )
}
