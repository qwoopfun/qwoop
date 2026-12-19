'use client'

import { useEffect, useRef, useSyncExternalStore } from 'react'
import { LIVE, WS_URL } from './api'

/**
 * The page's one live connection to the API's WebSocket (D3, Neon's 10/10 plan): every live part of
 * a page (the token page, the home pulse) subscribes to its channel here instead of opening its own
 * socket. It reconnects with a growing wait and jitter, subscribes again after every reconnect, and
 * then tells each subscriber to read its data again: events sent while the socket was down are not
 * replayed, so a resync is the only way not to miss them. Coming back to the tab (from Pera or Defly
 * on a phone) does the same at once.
 *
 * The health it reports is honest: the API sends `round` each time its indexer reads a new Algorand
 * block (~2.8 s), so "live" means a block arrived in the last 6 seconds, not merely an open socket.
 */

export type FeedHealth = 'live' | 'syncing' | 'paused'

export interface FeedState {
  /** Something on the page uses the feed; the indicator shows only then. */
  readonly active: boolean
  readonly health: FeedHealth
  readonly open: boolean
  /** The newest indexed round and when it came (ms since epoch); null before the first. */
  readonly round: string | null
  readonly roundAt: number | null
  /** The last ping's round trip, ms. */
  readonly rtt: number | null
  /** When the feed started (ms): before the first block, its age counts from here. */
  readonly startedAt: number | null
}

/** A block within this long: live. Up to PAUSED_MS: syncing. Beyond: paused (Neon: 6 s / 15 s). */
const LIVE_MS = 6_000
const PAUSED_MS = 15_000
const PING_MS = 20_000
/** No pong this long after a ping: the socket is half-open (a phone back from the wallet app), so it is dropped. */
const PONG_MS = 8_000
/** The wait between attempts goes back to 1 s only after a socket stayed open this long: a server that closes
 * right after opening (a restart, a refused origin) is not hammered every second by every browser. */
const STABLE_MS = 10_000
const MAX_WAIT_MS = 30_000

type Handler = (msg: { type?: string; ch?: string; [k: string]: unknown }) => void
interface Sub {
  readonly ch: string
  readonly onMessage: Handler
  /** Called after a reconnect or a return to the tab: read the data again. */
  readonly onResync?: (() => void) | undefined
}

const subs = new Set<Sub>()
let ws: WebSocket | null = null
let wait = 1_000
let retry: ReturnType<typeof setTimeout> | null = null
let pinger: ReturnType<typeof setInterval> | null = null
let ager: ReturnType<typeof setInterval> | null = null
let pingSent = 0
let pongCheck: ReturnType<typeof setTimeout> | null = null
let stable: ReturnType<typeof setTimeout> | null = null
// the first open is not a reconnect: the subscribers have just read their data
let everOpen = false

let state: FeedState = { active: false, health: 'syncing', open: false, round: null, roundAt: null, rtt: null, startedAt: null }
const listeners = new Set<() => void>()
function set(next: Partial<FeedState>): void {
  const merged = { ...state, ...next }
  merged.health = healthOf(merged)
  if (merged.active === state.active && merged.health === state.health && merged.open === state.open && merged.round === state.round && merged.rtt === state.rtt && merged.roundAt === state.roundAt && merged.startedAt === state.startedAt) return
  state = merged
  for (const f of listeners) f()
}

/** The health from the state and the clock (exported for tests). */
export function healthOf(s: Pick<FeedState, 'open' | 'roundAt'> & { startedAt?: number | null }, now = Date.now()): FeedHealth {
  // before the first block the clock runs from the start: a page that has just opened is syncing, not paused
  const since = s.roundAt ?? s.startedAt ?? null
  if (since === null) return s.open ? 'syncing' : 'paused'
  const age = now - since
  if (age <= LIVE_MS && s.open && s.roundAt !== null) return 'live'
  if (age <= PAUSED_MS) return 'syncing'
  return 'paused'
}

function channels(): Set<string> {
  return new Set([...subs].map((s) => s.ch))
}

function send(o: unknown): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
}

function connect(): void {
  if (ws !== null || subs.size === 0 || !LIVE) return
  if (retry) clearTimeout(retry)
  retry = null
  const sock = new WebSocket(WS_URL)
  ws = sock
  sock.onopen = () => {
    if (ws !== sock) return
    if (stable) clearTimeout(stable)
    stable = setTimeout(() => {
      stable = null
      if (ws === sock) wait = 1_000
    }, STABLE_MS)
    set({ open: true })
    send({ op: 'sub', ch: 'round' })
    for (const ch of channels()) send({ op: 'sub', ch })
    if (everOpen) resync()
    everOpen = true
    ping()
  }
  sock.onmessage = (m) => {
    if (ws !== sock) return
    let msg: { type?: string; ch?: string; round?: unknown }
    try {
      msg = JSON.parse(String(m.data)) as typeof msg
    } catch {
      return
    }
    if (msg.type === 'pong') {
      if (pingSent > 0) set({ rtt: Date.now() - pingSent })
      pingSent = 0
      return
    }
    // a new block: the heartbeat. The hello carries the last round the API knew, which may be old: shown, not counted
    if (msg.type === 'round' && msg.round != null) return set({ round: String(msg.round), roundAt: Date.now() })
    if (msg.type === 'hello' && msg.round != null && state.round === null) set({ round: String(msg.round) })
    for (const s of subs) if (msg.ch === s.ch) s.onMessage(msg)
  }
  sock.onclose = (e) => {
    // an old socket closing after a new one opened (a page change) changes nothing
    if (ws !== sock) return
    ws = null
    if (stable) clearTimeout(stable)
    stable = null
    // refused by policy (1008: this origin is not allowed): trying again soon cannot help
    if (e.code === 1008) wait = MAX_WAIT_MS
    pingSent = 0
    if (pongCheck) clearTimeout(pongCheck)
    pongCheck = null
    set({ open: false })
    if (subs.size === 0) return
    // a little jitter: a restarted API does not get every browser back in the same second
    retry = setTimeout(connect, wait + Math.floor(Math.random() * 400))
    wait = Math.min(wait * 2, MAX_WAIT_MS)
  }
}

function ping(): void {
  if (ws?.readyState !== WebSocket.OPEN) return
  pingSent = Date.now()
  send({ op: 'ping' })
  if (pongCheck) clearTimeout(pongCheck)
  pongCheck = setTimeout(() => {
    pongCheck = null
    if (pingSent > 0) reconnect()
  }, PONG_MS)
}

/** Drops the socket, whatever state it is in, and opens a new one now. */
function reconnect(): void {
  const sock = ws
  ws = null
  pingSent = 0
  if (pongCheck) clearTimeout(pongCheck)
  pongCheck = null
  if (sock) {
    sock.onopen = sock.onmessage = sock.onclose = null
    try {
      sock.close()
    } catch {
      // already closed
    }
  }
  set({ open: false })
  wait = 1_000
  connect()
}

function resync(): void {
  for (const s of subs) s.onResync?.()
}

/** Back on the tab: reconnect now if the socket is down, and read the data again either way. */
function onVisible(): void {
  if (document.visibilityState !== 'visible') return
  // a socket that is not open, or open with no block for a while, may be a dead one the phone kept: a new one
  if (ws === null || ws.readyState !== WebSocket.OPEN || state.health !== 'live') reconnect()
  else {
    resync()
    ping()
  }
}

function start(): void {
  set({ active: true, startedAt: Date.now() })
  document.addEventListener('visibilitychange', onVisible)
  pinger = setInterval(ping, PING_MS)
  // the health moves with the clock too: no block for a while turns "live" into "syncing"
  ager = setInterval(() => set({}), 1_000)
  connect()
}

function stop(): void {
  document.removeEventListener('visibilitychange', onVisible)
  if (pinger) clearInterval(pinger)
  if (ager) clearInterval(ager)
  if (retry) clearTimeout(retry)
  if (pongCheck) clearTimeout(pongCheck)
  if (stable) clearTimeout(stable)
  pinger = ager = retry = pongCheck = stable = null
  const sock = ws
  ws = null
  pingSent = 0
  everOpen = false
  if (sock) {
    sock.onopen = sock.onmessage = sock.onclose = null
    sock.close()
  }
  // the next page starts its own clock: an old block time would read as "paused" at once
  set({ active: false, open: false, roundAt: null, rtt: null })
}

/** The indicator's Retry: connect now if down, and read the data again. */
export function retryFeed(): void {
  if (subs.size === 0) return
  if (ws === null || ws.readyState !== WebSocket.OPEN || state.health !== 'live') reconnect()
  else resync()
}

/** Whether the socket is open now (a fallback poll runs only while it is not). */
export const feedIsOpen = (): boolean => state.open && state.health !== 'paused'

/** Subscribes to one channel of the feed; returns the unsubscribe. */
export function subscribeFeed(sub: Sub): () => void {
  if (!LIVE) return () => undefined
  const had = channels().has(sub.ch)
  subs.add(sub)
  if (subs.size === 1) start()
  else if (!had && sub.ch !== 'round') send({ op: 'sub', ch: sub.ch })
  return () => {
    subs.delete(sub)
    if (subs.size === 0) stop()
    // 'round' is the heartbeat every page counts on: it stays subscribed while anyone listens
    else if (sub.ch !== 'round' && !channels().has(sub.ch)) send({ op: 'unsub', ch: sub.ch })
  }
}

/** A component's subscription: `ch` null subscribes to nothing. The latest handlers run, without re-subscribing. */
export function useFeed(ch: string | null, onMessage: Handler, onResync?: () => void): void {
  const ref = useRef<{ onMessage: Handler; onResync?: (() => void) | undefined }>({ onMessage })
  useEffect(() => {
    ref.current = { onMessage, onResync }
  })
  useEffect(() => {
    if (ch === null) return
    return subscribeFeed({ ch, onMessage: (m) => ref.current.onMessage(m), onResync: () => ref.current.onResync?.() })
  }, [ch])
}

const SERVER_STATE: FeedState = { active: false, health: 'syncing', open: false, round: null, roundAt: null, rtt: null, startedAt: null }

/** The feed's state for the indicator. */
export function useFeedState(): FeedState {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f)
      return () => listeners.delete(f)
    },
    () => state,
    () => SERVER_STATE,
  )
}
