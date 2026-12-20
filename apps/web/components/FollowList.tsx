'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { type FollowKind, api } from '@/lib/api'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { WalletDot } from './bits'
import { Name } from './Name'

const TITLE: Record<FollowKind, string> = { followers: 'Followers', following: 'Following' }
const EMPTY: Record<FollowKind, string> = { followers: 'Nobody follows this wallet yet.', following: 'This wallet follows nobody yet.' }

const day = (t: number) => new Date(t * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })

interface Rows {
  accounts: { address: string; at: number }[]
  next: string | null
}

export interface FollowListProps {
  /** The profile's wallet. */
  readonly address: string
  /** The open list, or null when the dialog is closed. */
  readonly kind: FollowKind | null
  readonly onKind: (k: FollowKind) => void
  readonly onClose: () => void
  /** The signed-in wallet and whom it follows (null when nobody is signed in, or the list is not read yet). */
  readonly me: string | null
  readonly mine: ReadonlySet<string> | null
  /** Follow or unfollow a wallet in the list (asks for a session when there is none). */
  readonly onFollow: (who: string, on: boolean) => void
}

/**
 * A profile's Followers and Following, 50 at a time, from GET /v1/accounts/:address/follows. A modal
 * dialog with both lists as tabs; every row links to that wallet's profile and has its Follow button.
 */
export function FollowList({ address, kind, onKind, onClose, me, mine, onFollow }: FollowListProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [rows, setRows] = useState<Rows | null>(null)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const open = kind !== null

  useEffect(() => {
    const d = dialog.current
    if (open && d && !d.open) d.showModal()
    if (!open && d?.open) d.close()
  }, [open])
  useFocusTrap(open, { ref: dialog })

  useEffect(() => {
    if (!kind) return
    let alive = true
    setRows(null)
    setError(false)
    api.follows(address, kind).then(
      (r) => alive && setRows({ accounts: r.accounts, next: r.next }),
      () => alive && setError(true),
    )
    return () => {
      alive = false
    }
  }, [address, kind])

  const more = async () => {
    if (!kind || !rows?.next) return
    setBusy(true)
    try {
      const r = await api.follows(address, kind, rows.next)
      setRows((x) => (x ? { accounts: [...x.accounts, ...r.accounts.filter((a) => !x.accounts.some((y) => y.address === a.address))], next: r.next } : x))
    } catch {
      // the button stays: try again
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog ref={dialog} className="pf-dialog" aria-labelledby="pf-follows-t" onClose={onClose} onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}>
      {kind && (
        <div className="pf-dialog-card">
          <header className="pf-dialog-head">
            <h2 id="pf-follows-t">{TITLE[kind]}</h2>
            <button type="button" className="pf-icon" aria-label="Close" onClick={() => dialog.current?.close()}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </header>
          <div className="seg2 seg-sm" role="group" aria-label="List">
            {(['followers', 'following'] as const).map((k) => (
              <button key={k} type="button" className={k === kind ? 'on' : ''} aria-pressed={k === kind} onClick={() => onKind(k)}>
                {TITLE[k]}
              </button>
            ))}
          </div>
          {error && (
            <p className="empty" role="alert">
              Can&apos;t reach the Qwoop API right now.
            </p>
          )}
          {!error && rows === null && <p className="empty">Loading…</p>}
          {rows && rows.accounts.length === 0 && <p className="empty none" data-glyph="list">{EMPTY[kind]}</p>}
          {rows && rows.accounts.length > 0 && (
            <ul className="pf-follows">
              {rows.accounts.map((a) => {
                const on = mine?.has(a.address) === true
                return (
                  <li key={a.address}>
                    <Link prefetch={false} href={`/u/${a.address}`} className="pf-follow-row" onClick={() => dialog.current?.close()}>
                      <WalletDot address={a.address} />
                      <span className="pf-follow-name">
                        <b>
                          <Name address={a.address} />
                        </b>
                        <span className="fine">since {day(a.at)}</span>
                      </span>
                    </Link>
                    {a.address !== me && (
                      <button type="button" className={`call-follow ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => onFollow(a.address, !on)}>
                        {on ? 'Following' : 'Follow'}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {rows?.next && (
            <button type="button" className="btn calls-more" onClick={() => void more()} disabled={busy}>
              {busy ? 'Loading…' : 'Show more'}
            </button>
          )}
        </div>
      )}
    </dialog>
  )
}
