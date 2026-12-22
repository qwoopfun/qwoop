'use client'

import { cleanLabel } from '@qwoop/market'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { fmtTokens } from '@/lib/format'
import { type AccountLocks as Locks, fmtUnlock, fmtUntil, lockerApi, tokens } from '@/lib/locker'
import { useTx } from '@/lib/useTx'
import { OwnLockActions, TxNote } from './LocksPanel'

/**
 * A wallet's token locks (QwoopLocker) on its profile: open ones first, then the withdrawn ones.
 * The wallet's owner gets Withdraw (after the date) and Extend on each open lock. Nothing shows when
 * the locker is off or the wallet never locked anything.
 */
export function AccountLocks({ address, me }: { address: string; me: boolean }) {
  const tx = useTx()
  const [data, setData] = useState<Locks | null>(null)
  const [bump, setBump] = useState(0)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    let alive = true
    lockerApi.account(address).then(
      (d) => alive && setData(d),
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [address, bump])

  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000)
    return () => clearInterval(t)
  }, [])

  // the indexer writes the change a block or two after it lands
  const refresh = useCallback(() => {
    setBump((n) => n + 1)
    setTimeout(() => setBump((n) => n + 1), 4_000)
  }, [])

  const locks = data?.enabled ? (data.locks ?? []) : []
  if (locks.length === 0) return null
  return (
    <section className="locks-account" aria-label="Token locks">
      <h3 className="locks-title">Locked in QwoopLocker</h3>
      <div className="dtable locks-table">
        <div className="drow dhead">
          <span>Token</span>
          <span className="r">Amount</span>
          <span>Unlocks</span>
          <span className="r">Status</span>
        </div>
        {locks.map((l) => {
          const unit = cleanLabel(l.ticker ?? '') || `ASA ${l.assetId}`
          const href = l.qwoop ? `/t/${l.assetId}` : `/m/${l.assetId}`
          const open = l.withdrawnAt === null
          return (
            <div key={l.lockId} className="drow">
              <span>
                <Link href={href}>{l.name ? cleanLabel(l.name) : unit}</Link> <span className="ticker">{unit}</span>
              </span>
              <span className="r tnum">{fmtTokens(tokens(l.amount, l.decimals))}</span>
              <span>
                <time dateTime={new Date(l.unlockAt * 1000).toISOString()}>{fmtUnlock(l.unlockAt)}</time>
              </span>
              <span className="r">
                {!open ? <span className="fine">withdrawn</span> : now >= l.unlockAt ? <span className="fine up">unlocked</span> : <span className="fine">{fmtUntil(l.unlockAt, now)}</span>}
              </span>
              {me && open && (
                <div className="locks-acts">
                  <OwnLockActions lock={{ lockId: l.lockId, assetId: l.assetId, amount: l.amount, unlockAt: l.unlockAt, lockedAt: l.createdAt }} now={now} tx={tx} onDone={refresh} />
                </div>
              )}
            </div>
          )
        })}
      </div>
      <TxNote tx={tx} />
      <p className="fine">Nobody can withdraw a lock before its date, not its owner and not Qwoop. <Link href="/risks#locker">How locks work</Link></p>
    </section>
  )
}
