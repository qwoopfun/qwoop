'use client'

import { useWallet } from '@/lib/wallet'
import { useCallback, useEffect, useState } from 'react'
import { API, type RewardsView, api, micro } from '@/lib/api'
import { PHASE_LABEL, type TxPhase, useTx } from '@/lib/useTx'
import { useIsFalcon } from './Wallet'

const rebate = (v: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4, minimumFractionDigits: 0 }).format(v)
const weekOf = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

function readyIn(iso: string, now: number): string {
  const s = Math.max(0, (Date.parse(iso) - now) / 1_000)
  if (s < 3_600) return `${Math.max(1, Math.ceil(s / 60))}m`
  return `${Math.ceil(s / 3_600)}h`
}

interface CardProps {
  view: RewardsView
  now: number
  phase: TxPhase
  error: string | null
  claimedNow: number | null
  onClaim: (() => void) | null
  demo?: boolean
}

const listUrl = (l: { appId: string; week: string }) => `${API}/v1/rewards/weeks/${l.week.slice(0, 10)}${l.appId !== '' ? `?app=${l.appId}` : ''}`

/** The fee rebate card: what is ready to claim, what comes next, and the rules next to the button. */
export function CashbackCard({ view, now, phase, error, claimedNow, onClaim, demo = false }: CardProps) {
  const live = view.live
  const payout = micro(live?.payout)
  const owed = micro(live?.total) - micro(live?.claimed)
  const deposit = micro(view.rules?.boxDeposit)
  const sponsoredFrom = view.rules?.sponsoredFrom != null ? micro(view.rules.sponsoredFrom) : null
  const busy = phase === 'building' || phase === 'signing' || phase === 'sending'
  const history = view.history ?? []
  // each rewards app publishes its own list (an older API sends no parts: the live week's one list)
  const lists = view.apps !== undefined ? view.apps.filter((a): a is typeof a & { week: string } => a.week !== null) : live?.week ? [{ appId: '', week: live.week }] : []

  let feeLine: string
  if (live?.sponsorEligible) feeLine = 'Network fee on us.'
  else if (sponsoredFrom !== null) feeLine = `You pay the small network fee. We cover it on claims of ${rebate(sponsoredFrom)} ALGO or more.`
  else feeLine = 'You pay the small network fee.'

  return (
    <section className="panel cashback" aria-labelledby="cashback-title">
      <div className="panel-head">
        <h2 id="cashback-title">Fee rebate</h2>
        <span className="tag">weekly</span>
      </div>

      <div className="cb-main">
        <div>
          <p className="cb-label">Ready to claim</p>
          <p className="cb-amount tnum">
            {rebate(payout)} <span>ALGO</span>
          </p>
        </div>
        {payout > 0 && (
          <div className="cb-action">
            <button className="btn btn-brand" disabled={busy || onClaim === null} onClick={() => onClaim?.()}>
              {busy ? PHASE_LABEL[phase] : `Claim ${rebate(payout)} ALGO`}
            </button>
            <p className="fine">{feeLine}</p>
          </div>
        )}
      </div>

      {claimedNow !== null && <p className="cb-done" role="status">Sent to your wallet: {rebate(claimedNow)} ALGO.</p>}
      {error && (
        <p className="cb-error" role="alert">
          {error}
        </p>
      )}
      {payout === 0 && owed > 0 && live?.firstClaim && (
        <p className="fine">
          {rebate(owed)} ALGO so far. Your first claim keeps {rebate(deposit)} ALGO back as the chain&apos;s storage deposit, so it opens once you have more than that. It keeps adding up week to week.
        </p>
      )}
      {view.pending && (
        <p className="cb-next">
          Next: <b className="tnum">+{rebate(micro(view.pending.share))} ALGO</b>, ready in {readyIn(view.pending.liveAt, now)}
        </p>
      )}
      {payout === 0 && owed <= 0 && !view.pending && history.length === 0 && <p className="cb-next mut">Nothing yet. When you trade on a curve, part of the platform fee can come back here each week.</p>}

      {history.length > 0 && (
        <ul className="cb-weeks">
          {history.slice(0, 4).map((h) => (
            <li key={h.week}>
              <span>Week of {weekOf(h.week)}</span>
              {h.state === 'cancelled' ? <span className="mut">cancelled, counted the week after</span> : <span className="tnum">+{rebate(micro(h.share))} ALGO</span>}
            </li>
          ))}
        </ul>
      )}

      <p className="fine cb-rules">
        Each week, part of the platform fee you paid on the curves can come back to you. It is paid only from the consensus rewards of the ALGO held in the curves, at most half of your fee. The amount changes every week and can be zero.
        {!demo && lists.length === 1 && (
          <>
            {' '}
            <a className="linkish" href={listUrl(lists[0]!)} target="_blank" rel="noreferrer">
              Check this week&apos;s list
            </a>
          </>
        )}
        {!demo && lists.length > 1 && (
          <>
            {' '}
            Check this week&apos;s lists:{' '}
            {lists.map((l, i) => (
              <span key={l.appId}>
                {i > 0 && ' · '}
                <a className="linkish" href={listUrl(l)} target="_blank" rel="noreferrer">
                  {i === 0 ? 'first factory' : 'new factory'}
                </a>
              </span>
            ))}
          </>
        )}
      </p>
    </section>
  )
}

/** The connected wallet's fee rebate, with its claim. */
export function Cashback() {
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const [view, setView] = useState<RewardsView | null>(null)
  const [failed, setFailed] = useState(false)
  const [claimedNow, setClaimedNow] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(() => {
    if (!activeAddress) return
    api
      .rewards(activeAddress)
      .then((v) => {
        setView(v)
        setFailed(false)
        setNow(Date.now())
      })
      .catch(() => setFailed(true))
  }, [activeAddress])

  useEffect(() => {
    setClaimedNow(null)
    load()
  }, [load])

  if (!activeAddress) return null
  if (failed && view === null)
    return (
      <p className="empty" role="alert">
        Can&apos;t load your fee rebate right now.{' '}
        <button className="linkish" onClick={load}>
          Try again
        </button>
      </p>
    )
  if (view === null || !view.enabled) return null

  const claim = async () => {
    setClaimedNow(null)
    const r = await tx.run('claimRewards', { falcon })
    if (r) {
      // one claim per rewards app that owed something: the result is the first one's, the view has their sum
      const parts = (view.apps ?? []).filter((a) => micro(a.payout) > 0).length
      setClaimedNow(parts > 1 ? micro(view.live?.payout) : micro(r.result ?? view.live?.payout))
      load()
    }
  }
  return <CashbackCard view={view} now={now} phase={tx.phase} error={tx.error} claimedNow={claimedNow} onClaim={() => void claim()} />
}

const DEMO_NOW = Date.UTC(2026, 11, 15, 9, 0)
const DEMO_VIEW: RewardsView = {
  enabled: true,
  live: { week: '2026-11-30T00:00:00.000Z', total: '1873400', claimed: '412000', payout: '1461400', firstClaim: false, proof: null, sponsorEligible: true },
  pending: { week: '2026-12-07T00:00:00.000Z', total: '2184900', share: '311500', liveAt: '2026-12-16T16:00:00.000Z' },
  history: [
    { week: '2026-11-30T00:00:00.000Z', weekEnd: '2026-12-07T00:00:00.000Z', state: 'live', feePaid: '2922800', share: '1461400', total: '1873400' },
    { week: '2026-11-23T00:00:00.000Z', weekEnd: '2026-11-30T00:00:00.000Z', state: 'live', feePaid: '824000', share: '412000', total: '412000' },
  ],
  rules: { sponsoredFrom: '250000', boxDeposit: '18900', capBps: '5000' },
}

/** The card on made-up numbers, before the app runs on chain. */
export function DemoCashback() {
  return (
    <>
      <CashbackCard view={DEMO_VIEW} now={DEMO_NOW} phase="idle" error={null} claimedNow={null} onClaim={null} demo />
      <p className="demo-note">Demo numbers. Fee rebates start when Qwoop launches.</p>
    </>
  )
}
