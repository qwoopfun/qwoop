'use client'

import { useEffect, useId, useState } from 'react'
import { ApiError, type FundOptions, type FundPair, type FundShift, type FundTo, LIVE, api } from '@/lib/api'
import { useWallet } from '@/lib/wallet'

/** The shift the visitor opened last, so a reload or a closed tab can pick it up again. */
const SAVED = 'qwoop.fund.shift'
/** SideShift statuses after which nothing more happens. */
const FINAL = new Set(['settled', 'refunded', 'expired'])

const STATUS: Record<string, string> = {
  waiting: 'Waiting for your deposit',
  pending: 'Deposit seen, waiting for confirmations',
  processing: 'Deposit confirmed, swapping',
  review: 'SideShift is reviewing the deposit',
  settling: 'Sending to your Algorand account',
  settled: 'Done: sent to your Algorand account',
  refund: 'Being refunded to your refund address',
  refunding: 'Being refunded to your refund address',
  refunded: 'Refunded to your refund address',
  expired: 'Expired: no deposit arrived in time',
  multiple: 'Several deposits arrived; each is handled on its own',
}

const ALGO_ADDRESS = /^[A-Z2-7]{58}$/

function message(e: unknown): string {
  if (e instanceof ApiError) return e.message
  return 'SideShift did not answer. Try again in a moment.'
}

export function FundFromChain() {
  const { activeAddress } = useWallet()
  const id = useId()
  const [options, setOptions] = useState<FundOptions | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [from, setFrom] = useState('usdc-base')
  const [to, setTo] = useState<FundTo>('algo')
  const [settle, setSettle] = useState('')
  const [refund, setRefund] = useState('')
  const [pair, setPair] = useState<FundPair | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shift, setShift] = useState<FundShift | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!LIVE) return setLoadError('Funding works on the live site only.')
    api.fundOptions().then(setOptions, (e) => setLoadError(message(e)))
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(SAVED) : null
    if (saved) api.fundShiftStatus(saved).then(setShift, () => window.localStorage.removeItem(SAVED))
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

  // follow an open shift until it ends
  useEffect(() => {
    if (shift === null || FINAL.has(shift.status)) return
    const t = window.setInterval(() => {
      api.fundShiftStatus(shift.id).then(setShift, () => undefined)
    }, 10_000)
    return () => window.clearInterval(t)
  }, [shift])

  const deposit = options?.deposits.find((d) => d.key === from)

  async function start(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!ALGO_ADDRESS.test(settle.trim())) return setError('Enter the Algorand address that should receive the funds.')
    if (refund.trim() === '') return setError(`Enter a refund address on ${deposit?.network ?? 'the sending chain'}.`)
    setBusy(true)
    try {
      const s = await api.fundShift({ from, to, settleAddress: settle.trim(), refundAddress: refund.trim() })
      window.localStorage.setItem(SAVED, s.id)
      setShift(s)
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    window.localStorage.removeItem(SAVED)
    setShift(null)
    setCopied(false)
  }

  async function copy(text: string) {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  if (loadError) return <p className="fund-note">{loadError}</p>
  if (options === null) return <p className="fund-note">Loading…</p>
  if (!options.enabled) return <p className="fund-note">Funding from other chains is not switched on yet.</p>
  if (!options.permitted) return <p className="fund-note">SideShift does not serve your region, so this page cannot open a swap for you.</p>

  if (shift !== null) {
    return (
      <section className="fund-box" aria-live="polite">
        <p className="fund-status">
          <b>{STATUS[shift.status] ?? shift.status}</b>
        </p>
        {shift.status === 'waiting' && shift.depositAddress && (
          <>
            <p>
              Send <b>{shift.depositCoin}</b> on <b>{shift.depositNetwork}</b>, between {shift.depositMin ?? '?'} and {shift.depositMax ?? '?'}, to:
            </p>
            <div className="fund-addr">
              <code>{shift.depositAddress}</code>
              <button type="button" className="btn btn-sm" onClick={() => void copy(shift.depositAddress!)}>
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            {shift.depositMemo && (
              <p className="fund-warn">
                Include this memo with the deposit, or it can be lost: <code>{shift.depositMemo}</code>
              </p>
            )}
            <p className="fund-fine">
              Send only {shift.depositCoin} on {shift.depositNetwork}. Other coins or networks sent here can be lost. The rate is set when the deposit arrives. Open until {new Date(shift.expiresAt).toLocaleString()}.
            </p>
          </>
        )}
        {shift.settleAmount && (
          <p>
            You receive <b>{shift.settleAmount} {shift.settleCoin}</b> at <code className="fund-short">{shift.settleAddress}</code>.
          </p>
        )}
        <p className="fund-fine">
          Order <code>{shift.id}</code> at SideShift:{' '}
          <a href={`https://sideshift.ai/orders/${encodeURIComponent(shift.id)}`} target="_blank" rel="noopener noreferrer">
            follow it there
          </a>
          . Keep the order ID private.
        </p>
        <button type="button" className="btn" onClick={reset}>
          {FINAL.has(shift.status) ? 'Fund again' : 'Start over'}
        </button>
      </section>
    )
  }

  return (
    <form className="fund-form" onSubmit={start}>
      <label htmlFor={`${id}-from`}>You send</label>
      <select id={`${id}-from`} value={from} onChange={(e) => setFrom(e.target.value)}>
        {options.deposits.map((d) => (
          <option key={d.key} value={d.key}>
            {d.label}
          </option>
        ))}
      </select>

      <fieldset className="fund-to">
        <legend>You receive on Algorand</legend>
        <label>
          <input type="radio" name={`${id}-to`} checked={to === 'algo'} onChange={() => setTo('algo')} /> ALGO
        </label>
        <label>
          <input type="radio" name={`${id}-to`} checked={to === 'usdc'} onChange={() => setTo('usdc')} /> USDC (needs the USDC opt-in)
        </label>
      </fieldset>

      {pair && (
        <p className="fund-rate">
          About <b>{Number(pair.rate).toLocaleString(undefined, { maximumSignificantDigits: 6 })}</b> {to.toUpperCase()} per {deposit?.coin}. Minimum {pair.min} {deposit?.coin}, maximum {pair.max}.
        </p>
      )}

      <label htmlFor={`${id}-settle`}>Your Algorand address</label>
      <input id={`${id}-settle`} value={settle} onChange={(e) => setSettle(e.target.value)} placeholder="Connect a wallet or paste an address" autoComplete="off" spellCheck={false} />

      <label htmlFor={`${id}-refund`}>Refund address on {deposit?.network ?? 'the sending chain'}</label>
      <input id={`${id}-refund`} value={refund} onChange={(e) => setRefund(e.target.value)} placeholder="Where SideShift sends it back if the swap fails" autoComplete="off" spellCheck={false} />

      {error && <p className="vj-err">{error}</p>}
      <button type="submit" className="btn btn-brand" disabled={busy}>
        {busy ? 'Opening…' : 'Get a deposit address'}
      </button>
    </form>
  )
}
