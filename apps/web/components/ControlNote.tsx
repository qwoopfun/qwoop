'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { LIVE, NETWORK, api } from '@/lib/api'
import { DAY_MS, LIST_DAYS, NOTE_DAYS, type TokenChange, byToken, coveredFrom, labelOf, readHeld, readName } from '@/lib/controlAlert'
import { day } from '@/lib/controlUse'
import { explorer } from '@/lib/market'
import { useWallet } from '@/lib/wallet'
import { AssetLogo } from './AssetLogo'
import { GovPopup } from './GovPopup'
import { Label } from './NotOfficial'

/** At most this many frozen tokens are named on "Your tokens"; the rest are counted. */
const FROZEN_SHOWN = 5
const ROWS_SHOWN = 5

const seenKey = (id: string) => `qwoop.ctl.seen.${id}`
const seen = (id: string) => {
  try {
    return localStorage.getItem(seenKey(id)) === '1'
  } catch {
    // nowhere to remember that it was closed: it would come back on every page
    return true
  }
}

/**
 * The tokens this wallet holds whose manager, freeze or clawback changed in the last 30 days and whose
 * note was not closed yet. undefined while it is being worked out. The wallet is only read when there is
 * something to compare it with, and never on the pages that show no note (`off`), so most visits ask the
 * node nothing.
 */
function useControlNote(address: string | null, off: boolean): TokenChange[] | undefined {
  const [found, setFound] = useState<{ of: string; list: TokenChange[] } | null>(null)
  const done = found !== null && found.of === address
  useEffect(() => {
    if (!LIVE || address === null || off || done) return
    const ac = new AbortController()
    const run = async () => {
      const { changes } = await api.controlChanges(undefined, ac.signal)
      const fresh = byToken(changes, Date.now() - NOTE_DAYS * DAY_MS, address).filter((t) => !seen(t.id))
      if (fresh.length === 0) return []
      const held = await readHeld(NETWORK, address, ac.signal)
      return fresh.filter((t) => held.has(t.assetId))
    }
    run()
      .catch(() => [])
      .then((list) => !ac.signal.aborted && setFound({ of: address, list }))
    return () => ac.abort()
  }, [address, off, done])
  return done ? found.list : undefined
}

/**
 * The one note in the corner, for a connected wallet: a token it holds changed who controls it, or else the
 * governance note. Neither covers the page or takes the focus, and both stay off the trading pages, the
 * vote and the launch form.
 */
export function CornerNote() {
  const path = usePathname()
  const me = useWallet().activeAddress ?? null
  const quiet = /^\/(vote|launch|t|m)(\/|$)/.test(path)
  const list = useControlNote(me, quiet || path === '/me')
  const [closed, setClosed] = useState(false)
  useEffect(() => setClosed(false), [me])
  // "Your tokens" says it in full, so the note does not repeat it there: the corner is the vote's
  if (path === '/me') return <GovPopup />
  if (me !== null && LIVE && list === undefined) return null
  if (list === undefined || list.length === 0) return <GovPopup />
  // once closed the corner stays empty: the governance note waits for the next visit
  if (closed || quiet) return null
  const close = () => {
    for (const t of list) {
      try {
        localStorage.setItem(seenKey(t.id), '1')
      } catch {
        // closed for this visit
      }
    }
    setClosed(true)
  }
  const one = list.length === 1 ? list[0] : undefined
  return (
    <aside className="gov-note" aria-label="A change in your tokens">
      <button type="button" className="gov-note-x" onClick={close} aria-label="Close">
        ×
      </button>
      <p className="gov-note-t">
        {one ? (
          <>
            <Label s={labelOf(one)} /> changed who controls it
          </>
        ) : (
          `${list.length} of your tokens changed who controls them`
        )}
      </p>
      <p className="gov-note-s">
        {one ? (
          `${day(one.time)}: ${one.changes
            .filter((c) => c.time === one.time)
            .map((c) => c.text)
            .join('. ')}.`
        ) : (
          <>
            {list.slice(0, 3).map((t, i) => (
              <span key={t.assetId}>
                {i > 0 && ', '}
                <Label s={labelOf(t)} />
              </span>
            ))}
            {list.length > 3 && ` and ${list.length - 3} more`}: a manager, freeze or clawback address moved or was dropped.
          </>
        )}
      </p>
      <p className="gov-note-a">
        <Link className="btn btn-sm btn-brand" href={one ? `/m/${one.assetId}#control` : '/me#control'} onClick={close}>
          See what changed
        </Link>
      </p>
    </aside>
  )
}

interface Read {
  of: string
  /** From when the list is whole. */
  from: number
  rows: TokenChange[]
  frozen: { assetId: string; name: string }[]
  moreFrozen: number
}

/**
 * On "Your tokens" (and on a watched wallet): which of its tokens changed who controls them in the last
 * year, each with its transaction, and which are frozen in it right now.
 */
export function ControlOfWallet({ address, mine = true }: { address: string; mine?: boolean }) {
  const [d, setD] = useState<Read | 'failed' | null>(null)
  const [all, setAll] = useState(false)
  useEffect(() => {
    if (!LIVE) return
    const ac = new AbortController()
    setD(null)
    const run = async (): Promise<Read> => {
      const [{ changes }, held] = await Promise.all([api.controlChanges(undefined, ac.signal), readHeld(NETWORK, address, ac.signal)])
      const since = Date.now() - LIST_DAYS * DAY_MS
      const ids = [...held].filter(([, frozen]) => frozen).map(([id]) => id)
      const frozen = await Promise.all(ids.slice(0, FROZEN_SHOWN).map(async (assetId) => ({ assetId, name: await readName(NETWORK, assetId, ac.signal) })))
      return { of: address, from: coveredFrom(changes, since), rows: byToken(changes, since).filter((t) => held.has(t.assetId)), frozen, moreFrozen: ids.length - frozen.length }
    }
    run().then(
      (r) => !ac.signal.aborted && setD(r),
      () => !ac.signal.aborted && setD('failed'),
    )
    return () => ac.abort()
  }, [address])
  const ready = d !== null
  useEffect(() => {
    if (ready && window.location.hash === '#control') document.getElementById('control')?.scrollIntoView({ block: 'start' })
  }, [ready])

  if (!LIVE) return null
  const rows = d !== null && d !== 'failed' ? (all ? d.rows : d.rows.slice(0, ROWS_SHOWN)) : []
  return (
    <section className="ctl-w" id="control" aria-labelledby="ctl-w-h">
      <h2 id="ctl-w-h" className="watch-h">
        {mine ? 'Who controls your tokens' : 'Who controls these tokens'}
      </h2>
      <p className="fine">
        Some tokens have a manager, a freeze or a clawback address. When one moves or is dropped, it shows here. We follow the tokens listed on the{' '}
        <Link className="linkish" href="/market">
          Market
        </Link>
        .
      </p>
      {d === null ? (
        <p className="empty">Loading…</p>
      ) : d === 'failed' ? (
        <p className="empty" role="alert">
          This wallet could not be read from the public node right now. Try again in a few minutes.
        </p>
      ) : (
        <>
          {d.frozen.map((f) => (
            <div key={f.assetId} className="ctl-row is-frozen">
              <AssetLogo assetId={f.assetId} mark={letter(f.name)} size={32} />
              <div>
                <b>
                  <Label s={f.name} /> is frozen in {mine ? 'your' : 'this'} wallet
                </b>
                <p>It cannot be sent or sold until its freeze address opens it.</p>
              </div>
              <a className="linkish" href={explorer(NETWORK, 'asset', f.assetId)} target="_blank" rel="noopener noreferrer">
                Asset ↗
              </a>
            </div>
          ))}
          {d.moreFrozen > 0 && <p className="fine">And {d.moreFrozen} more frozen.</p>}
          {rows.map((t) => (
            <div key={t.assetId} className="ctl-row">
              <AssetLogo assetId={t.assetId} mark={letter(labelOf(t))} size={32} />
              <div>
                <b>
                  <Label s={labelOf(t)} />
                </b>
                <ul>
                  {t.changes.map((c, i) => (
                    <li key={c.key}>
                      {/* a day is written once: one transaction often moves two addresses */}
                      <span className="tnum">{i > 0 && day(t.changes[i - 1]!.time) === day(c.time) ? <span className="sr-only">{day(c.time)}</span> : day(c.time)}</span>
                      <a className="linkish" href={explorer(NETWORK, 'transaction', c.txid)} target="_blank" rel="noopener noreferrer">
                        {whole(c.text)}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
              <Link className="linkish" prefetch={false} href={`/m/${t.assetId}#control`}>
                Full history
              </Link>
            </div>
          ))}
          {d.rows.length > ROWS_SHOWN && !all && (
            <button type="button" className="linkish" onClick={() => setAll(true)}>
              All {d.rows.length} tokens
            </button>
          )}
          {d.rows.length === 0 && <p className="empty">No token in {mine ? 'your' : 'this'} wallet changed who controls it since {day(new Date(d.from).toISOString())}.</p>}
        </>
      )}
    </section>
  )
}

/** A shortened address does not break at its dots at the end of a line. */
const whole = (s: string) => s.replaceAll('…', '\u2060…\u2060')
const letter = (s: string) => /[\p{L}\p{N}]/u.exec(s)?.[0].toUpperCase() ?? '?'
