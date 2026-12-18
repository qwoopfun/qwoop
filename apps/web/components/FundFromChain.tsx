'use client'

import Link from 'next/link'
import { useEffect, useId, useMemo, useState } from 'react'
import { ApiError, type FundOptions, type FundPair, type FundShift, type FundTo, LIVE, api } from '@/lib/api'
import { useWallet } from '@/lib/wallet'
import { CoinMark, NetMark, SideShiftMark, networkName } from './FundMarks'

/** The shift the visitor opened last, so a reload or a closed tab can pick it up again (RailNav reads it too). */
export const FUND_SAVED = 'qwoop.fund.shift'
/** Set while that shift is still running: the rail shows a live dot on Fund. */
export const FUND_LIVE = 'qwoop.fund.live'
/** SideShift statuses after which nothing more happens. */
const FINAL = new Set(['settled', 'refunded', 'expired'])

/** The four steps of the tracker and which SideShift statuses belong to each. */
const STEPS = ['Awaiting deposit', 'Confirming', 'Swapping', 'Delivered'] as const
const STEP_OF: Record<string, number> = { waiting: 0, pending: 1, processing: 2, review: 2, settling: 3, settled: 3 }
const MOVING = new Set(['pending', 'processing', 'settling'])

const STATUS: Record<string, [string, string]> = {
  waiting: ['Waiting for your deposit', 'Send within the limits below, to the address below.'],
  pending: ['Deposit detected', 'SideShift sees your deposit and waits for network confirmations.'],
  processing: ['Swapping', 'Deposit confirmed. SideShift is converting it.'],
  review: ['Under SideShift review', 'SideShift holds this deposit for a routine check. Follow it on your SideShift order page.'],
  settling: ['Sending to Algorand', 'Swap done. SideShift is sending to your Algorand account.'],
  settled: ['Delivered to your wallet', 'The funds are in your Algorand account.'],
  refund: ['Refunding your deposit', 'This swap could not complete. SideShift returns the funds to your refund address.'],
  refunding: ['Refunding your deposit', 'This swap could not complete. SideShift returns the funds to your refund address.'],
  refunded: ['Refund sent', 'SideShift sent the funds back to your refund address.'],
  expired: ['Order expired', 'No deposit arrived in time. Do not send anything to the old address.'],
  multiple: ['Several deposits arrived', 'SideShift handles each deposit on its own. Check your order on SideShift.'],
}

const ALGO_ADDRESS = /^[A-Z2-7]{58}$/
const REFUND_HINT: Record<string, string> = { solana: 'Solana address', tron: 'T… address on Tron' }
const short = (a: string, n = 6) => (a.length > n * 2 + 3 ? `${a.slice(0, n)}…${a.slice(-n)}` : a)
const num = (v: string) => Number(v).toLocaleString('en-US', { maximumSignificantDigits: 6 })

function message(e: unknown): string {
  if (e instanceof ApiError) return e.message
  return 'SideShift did not answer. Your choices are still here: try again in a moment.'
}

function Gate({ title, text }: { title: string; text: React.ReactNode }) {
  return (
    <section className="fund-ticket fund-gate">
      <h2>{title}</h2>
      <p>{text}</p>
      <Link className="btn" href="/market">
        Back to Market
      </Link>
    </section>
  )
}

/** Paste from the clipboard into an address field, where the browser allows it. */
function PasteButton({ onPaste }: { onPaste: (v: string) => void }) {
  const [ok, setOk] = useState(false)
  useEffect(() => setOk(typeof navigator !== 'undefined' && !!navigator.clipboard?.readText), [])
  if (!ok) return null
  return (
    <button type="button" className="fund-paste" onClick={() => navigator.clipboard.readText().then((t) => onPaste(t.trim()), () => undefined)}>
      Paste
    </button>
  )
}

export function FundFromChain() {
  const { activeAddress } = useWallet()
  const id = useId()
  const [options, setOptions] = useState<FundOptions | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [coin, setCoin] = useState('USDC')
  const [from, setFrom] = useState('usdc-base')
  const [to, setTo] = useState<FundTo>('algo')
  const [settle, setSettle] = useState('')
  const [refund, setRefund] = useState('')
  const [pair, setPair] = useState<FundPair | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shift, setShift] = useState<FundShift | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  useEffect(() => {
    if (!LIVE) return setLoadError('live')
    api.fundOptions().then(setOptions, (e) => setLoadError(message(e)))
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(FUND_SAVED) : null
    if (saved) api.fundShiftStatus(saved).then(setShift, () => window.localStorage.removeItem(FUND_SAVED))
  }, [])

  useEffect(() => {
    if (activeAddress && settle === '') setSettle(activeAddress)
  }, [activeAddress, settle])

  useEffect(() => {
    if (!options?.enabled || !options.permitted) return
    const ctl = new AbortController()
    setPair(null)
    api.fundPair(from, to, ctl.signal).then(setPair, () => undefined)
    return () => ctl.abort()
  }, [from, to, options])

  // tell the rail whether a swap is still running
  useEffect(() => {
    if (shift !== null && !FINAL.has(shift.status)) window.localStorage.setItem(FUND_LIVE, '1')
    else window.localStorage.removeItem(FUND_LIVE)
    window.dispatchEvent(new Event('qwoop-fund'))
  }, [shift])

  // follow an open shift until it ends
  useEffect(() => {
    if (shift === null || FINAL.has(shift.status)) return
    const t = window.setInterval(() => {
      api.fundShiftStatus(shift.id).then(setShift, () => undefined)
    }, 10_000)
    return () => window.clearInterval(t)
  }, [shift])

  const coins = useMemo(() => [...new Set(options?.deposits.map((d) => d.coin) ?? [])], [options])
  const networks = useMemo(() => options?.deposits.filter((d) => d.coin === coin) ?? [], [options, coin])
  const deposit = options?.deposits.find((d) => d.key === from)
  const netLabel = deposit ? networkName(deposit.network) : 'the sending chain'

  function pickCoin(c: string) {
    setCoin(c)
    const first = options?.deposits.find((d) => d.coin === c)
    if (first) setFrom(first.key)
  }

  async function start(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!ALGO_ADDRESS.test(settle.trim())) return setError('Enter the Algorand address that should receive the funds (58 characters).')
    if (refund.trim() === '') return setError(`Enter a refund address on ${netLabel}.`)
    setBusy(true)
    try {
      const s = await api.fundShift({ from, to, settleAddress: settle.trim(), refundAddress: refund.trim() })
      window.localStorage.setItem(FUND_SAVED, s.id)
      window.dispatchEvent(new Event('qwoop-fund'))
      setShift(s)
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    window.localStorage.removeItem(FUND_SAVED)
    window.dispatchEvent(new Event('qwoop-fund'))
    setShift(null)
    setCopied(null)
    setConfirmReset(false)
  }

  async function copy(text: string, what: string) {
    await navigator.clipboard.writeText(text)
    setCopied(what)
    window.setTimeout(() => setCopied(null), 1500)
  }

  if (loadError === 'live') return <Gate title="Available on qwoop.fun" text="Funding from other chains runs on the live site only." />
  if (loadError) return <Gate title="SideShift did not answer" text={loadError} />
  if (options === null) return <section className="fund-ticket fund-loading" aria-busy="true" />
  if (!options.enabled) return <Gate title="Funding from other chains is paused" text="This route is switched off for now. You can send ALGO straight to your Algorand address from an exchange." />
  if (!options.permitted) return <Gate title="Not available in your region" text="SideShift does not serve your location, so this page cannot open a swap for you. You can still send ALGO straight to your Algorand address from an exchange that supports Algorand." />

  if (shift !== null) {
    const step = STEP_OF[shift.status] ?? -1
    const [title, text] = STATUS[shift.status] ?? [shift.status, '']
    const live = MOVING.has(shift.status)
    const done = shift.status === 'settled'
    const amber = shift.status === 'review' || shift.status.startsWith('refund') || shift.status === 'multiple'
    return (
      <section className={`fund-ticket fund-track${amber ? ' is-amber' : ''}${done ? ' is-done' : ''}`} aria-live="polite">
        <header className="fund-tk-head">
          <span>Your swap</span>
          {!FINAL.has(shift.status) && <span className="fund-poll">Updates every 10s</span>}
        </header>

        {step >= 0 && (
          <ol className="fund-steps">
            {STEPS.map((s, i) => (
              <li key={s} className={i < step || done ? 'is-past' : i === step ? 'is-now' : ''}>
                <i data-live={i === step && live ? 'true' : undefined}>
                  {(i < step || done) && (
                    <svg viewBox="0 0 24 24" className={done && i === 3 ? 'fund-check' : undefined} aria-hidden>
                      <path d="M5 12.5 10 17 19 7" />
                    </svg>
                  )}
                </i>
                <span>{s}</span>
              </li>
            ))}
          </ol>
        )}
        <div className="fund-route-track" data-live={live ? 'true' : undefined} aria-hidden />

        <h2 className="fund-st-title">{title}</h2>
        <p className="fund-st-text">{text}</p>

        {shift.status === 'waiting' && shift.depositAddress && (
          <div className="fund-deposit">
            <p className="fund-lock">
              <CoinMark coin={shift.depositCoin} size={22} />
              Send only <b>{shift.depositCoin}</b> on <b>{networkName(shift.depositNetwork)}</b>
              <NetMark network={shift.depositNetwork} size={18} />
            </p>
            {(shift.depositMin || shift.depositMax) && (
              <p className="fund-range">
                Amount: {shift.depositMin ?? '?'} to {shift.depositMax ?? '?'} {shift.depositCoin}
              </p>
            )}
            <code className="fund-dep-addr">
              <b>{shift.depositAddress.slice(0, 6)}</b>
              {shift.depositAddress.slice(6, -6)}
              <b>{shift.depositAddress.slice(-6)}</b>
            </code>
            <button type="button" className="btn btn-brand fund-copy" onClick={() => void copy(shift.depositAddress!, 'addr')}>
              {copied === 'addr' ? 'Copied' : 'Copy address'}
            </button>
            {shift.depositMemo && (
              <div className="fund-memo">
                <p>Memo required: include it with the deposit, or it may not be credited.</p>
                <code>{shift.depositMemo}</code>
                <button type="button" className="btn btn-sm" onClick={() => void copy(shift.depositMemo!, 'memo')}>
                  {copied === 'memo' ? 'Copied' : 'Copy memo'}
                </button>
              </div>
            )}
            <p className="fund-fine">
              Open until {new Date(shift.expiresAt).toLocaleString()}. The rate is set when the deposit arrives. Another coin, another network or an amount outside the limits can delay or lose the funds.
            </p>
          </div>
        )}

        <dl className="fund-receipt">
          {shift.depositAmount && (
            <>
              <dt>Sent</dt>
              <dd>
                {num(shift.depositAmount)} {shift.depositCoin}
              </dd>
            </>
          )}
          {shift.settleAmount && (
            <>
              <dt>{done ? 'Received' : 'You receive'}</dt>
              <dd>
                {num(shift.settleAmount)} {shift.settleCoin}
              </dd>
            </>
          )}
          <dt>Destination</dt>
          <dd>
            <code>{short(shift.settleAddress)}</code> ({shift.settleCoin})
          </dd>
          {shift.refundAddress && (
            <>
              <dt>Refund fallback</dt>
              <dd>
                <code>{short(shift.refundAddress)}</code> on {networkName(shift.depositNetwork)}
              </dd>
            </>
          )}
          {shift.settleHash && (
            <>
              <dt>Algorand transaction</dt>
              <dd>
                <a href={`https://allo.info/tx/${encodeURIComponent(shift.settleHash)}`} target="_blank" rel="noopener noreferrer">
                  {short(shift.settleHash)} ↗
                </a>
              </dd>
            </>
          )}
          <dt>SideShift order</dt>
          <dd>
            <a href={`https://sideshift.ai/orders/${encodeURIComponent(shift.id)}`} target="_blank" rel="noopener noreferrer">
              Track on SideShift ↗
            </a>{' '}
            <span className="fund-fine">keep the order ID private</span>
          </dd>
        </dl>
        {!FINAL.has(shift.status) && <p className="fund-fine">Safe to switch apps or refresh: this browser remembers your order.</p>}

        <div className="fund-actions">
          {done && (
            <Link className="btn btn-brand" href="/market">
              Trade on Market
            </Link>
          )}
          {FINAL.has(shift.status) ? (
            <button type="button" className="btn" onClick={reset}>
              {done ? 'Fund again' : 'Create a new deposit address'}
            </button>
          ) : shift.status === 'waiting' ? (
            <button type="button" className="btn" onClick={reset}>
              Change route <span className="fund-fine">(only if you have not sent anything)</span>
            </button>
          ) : confirmReset ? (
            <button type="button" className="btn" onClick={reset}>
              Save your SideShift order link first, then confirm
            </button>
          ) : (
            <button type="button" className="fund-link" onClick={() => setConfirmReset(true)}>
              Start a new swap
            </button>
          )}
        </div>
        <p className="fund-attr">
          Executed by <SideShiftMark />
        </p>
      </section>
    )
  }

  return (
    <form className="fund-ticket fund-form" onSubmit={start}>
      <header className="fund-tk-head">
        <span>Create a swap</span>
        <a className="fund-attr" href="https://sideshift.ai" target="_blank" rel="noopener noreferrer">
          Swaps powered by <SideShiftMark />
        </a>
      </header>

      <fieldset className="fund-group">
        <legend>You send</legend>
        <div className="fund-tiles fund-tiles-coins">
          {coins.map((c) => (
            <label key={c} className="fund-tile">
              <input type="radio" name={`${id}-coin`} checked={coin === c} onChange={() => pickCoin(c)} />
              <CoinMark coin={c} />
              <b>{c}</b>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="fund-group">
        <legend>From network</legend>
        <div className="fund-tiles fund-tiles-nets">
          {networks.map((d) => (
            <label key={d.key} className="fund-tile">
              <input type="radio" name={`${id}-net`} checked={from === d.key} onChange={() => setFrom(d.key)} />
              <NetMark network={d.network} />
              <b>{networkName(d.network)}</b>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="fund-seam">
        <div className="fund-route-track" aria-hidden />
        {pair ? (
          <>
            <p className="fund-rate">
              Est. rate: 1 {deposit?.coin} ≈ <b>{num(pair.rate)}</b> {to.toUpperCase()}
            </p>
            <p className="fund-limits">
              Min {num(pair.min)} · Max {num(pair.max)} {deposit?.coin}
            </p>
          </>
        ) : (
          <p className="fund-rate fund-rate-wait">Reading SideShift&apos;s rate…</p>
        )}
        <p className="fund-fine">SideShift&apos;s rate includes its fees and the network fees, and is set when your deposit arrives. Qwoop commission: 0%.</p>
      </div>

      <fieldset className="fund-group">
        <legend>You receive on Algorand</legend>
        <div className="fund-tiles fund-tiles-to">
          <label className="fund-tile fund-tile-wide">
            <input type="radio" name={`${id}-to`} checked={to === 'algo'} onChange={() => setTo('algo')} />
            <CoinMark coin="ALGO" />
            <span>
              <b>ALGO</b>
              <small>Native, nothing to set up</small>
            </span>
          </label>
          <label className="fund-tile fund-tile-wide">
            <input type="radio" name={`${id}-to`} checked={to === 'usdc'} onChange={() => setTo('usdc')} />
            <CoinMark coin="USDC" />
            <span>
              <b>USDC</b>
              <small>ASA 31566704 · needs the opt-in</small>
            </span>
          </label>
        </div>
        {to === 'usdc' && <p className="fund-callout">Your Algorand account must be opted in to USDC (ASA 31566704) before SideShift sends it. New to Algorand? Pick ALGO: no opt-in needed.</p>}
      </fieldset>

      <label className="fund-field" htmlFor={`${id}-settle`}>
        <span>
          Your Algorand address {activeAddress && settle === activeAddress && <em className="fund-badge">from your connected wallet</em>}
        </span>
        <span className="fund-input">
          <input id={`${id}-settle`} value={settle} onChange={(e) => setSettle(e.target.value)} placeholder="Paste your 58-character Algorand address" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <PasteButton onPaste={setSettle} />
        </span>
      </label>

      <label className="fund-field" htmlFor={`${id}-refund`}>
        <span>Refund address on {netLabel}</span>
        <span className="fund-input">
          <input id={`${id}-refund`} value={refund} onChange={(e) => setRefund(e.target.value)} placeholder={deposit ? (REFUND_HINT[deposit.network] ?? `0x… address on ${netLabel}`) : 'Refund address'} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <PasteButton onPaste={setRefund} />
        </span>
        <small className="fund-fine">Where SideShift sends it back if the swap fails. Use a wallet you control, not an exchange deposit address.</small>
      </label>

      {error && (
        <p className="vj-err" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-brand fund-submit" disabled={busy}>
        {busy ? 'Creating order…' : 'Create deposit address'}
      </button>
      <p className="fund-fine fund-center">Nothing moves when you click: this opens a SideShift order and gives you a one-time deposit address.</p>
    </form>
  )
}
