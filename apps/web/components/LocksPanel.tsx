'use client'

import { cleanLabel } from '@qwoop/market'
import { useWallet } from '@/lib/wallet'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { NETWORK, api, micro } from '@/lib/api'
import { explorerTx, fmtBps, fmtTokens } from '@/lib/format'
import {
  type AssetLocks,
  type ChainAssetFacts,
  DEFAULT_LOCK_BOX_MBR,
  DEFAULT_OPT_IN_COST,
  LOCK_PRESETS,
  type LockerConfig,
  addPreset,
  fmtUnlock,
  fmtUntil,
  fromBase,
  fromLocalInput,
  humanLocker,
  lockerApi,
  readAssetFacts,
  readHolding,
  toBase,
  toLocalInput,
  tokens,
} from '@/lib/locker'
import { VOTE_ASSET, votePowerText } from '@/lib/firstVote'
import { useLandOnHash } from '@/lib/landOnHash'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { Creator } from './bits'

type Tx = ReturnType<typeof useTx>

/** The API's 10-year cap less its margin, used until /v1/locks/config answers. */
const FALLBACK_MAX_SECONDS = 315_532_800 - 3_600
/** A lock must end at least this far ahead (the API refuses under a minute; this leaves time to sign). */
const MIN_AHEAD_SECONDS = 600

const algo = (v: bigint | string) => `${(Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ALGO`
const nowSec = () => Math.floor(Date.now() / 1000)

/** The clock the panels count down with: a slow tick is enough for "unlocks in 3 days". */
function useNow(): number {
  const [now, setNow] = useState(nowSec)
  useEffect(() => {
    const t = setInterval(() => setNow(nowSec()), 30_000)
    return () => clearInterval(t)
  }, [])
  return now
}

/** The result line under a locker action: the error said plainly, or the confirmation with its link. */
export function TxNote({ tx }: { tx: Tx }) {
  if (tx.phase === 'error' && tx.error)
    return (
      <p className="fine dn" role="alert">
        {humanLocker(tx.error)}
      </p>
    )
  if (tx.phase === 'done' && tx.result)
    return (
      <p className="fine up" role="status">
        {tx.result.state === 'confirmed' ? `Confirmed in block ${tx.result.round}.` : 'Sent; waiting for the block.'}{' '}
        <a href={explorerTx(tx.result.txid)} target="_blank" rel="noreferrer">
          See it on chain
        </a>
      </p>
    )
  return null
}

/** What a lock of $QWOOP until this date is worth in a vote; nothing for any other token. */
function VotePower({ asset, until, now, lockedAt = now }: { asset: string; until: number; now: number; lockedAt?: number }) {
  if (asset !== VOTE_ASSET || until <= now) return null
  const v = votePowerText(until, now, lockedAt)
  return <p className={v.none ? 'warn-note fine' : 'fine'}>Vote power: {v.text}.</p>
}

/** A date choice: the presets (counted from `from`) or a date and time of one's own. */
function DatePick({ from, value, onChange, idPrefix }: { from: number; value: number | null; onChange: (t: number | null) => void; idPrefix: string }) {
  const [custom, setCustom] = useState(false)
  const [text, setText] = useState('')
  const active = custom ? -1 : LOCK_PRESETS.findIndex((p) => value !== null && Math.abs(addPreset(from, p) - value) < 120)
  return (
    <>
      <div className="preset-row locks-presets" role="group" aria-label="Lock for">
        {LOCK_PRESETS.map((p, i) => (
          <button
            key={p.label}
            type="button"
            aria-pressed={active === i}
            className={active === i ? 'on' : ''}
            onClick={() => {
              setCustom(false)
              onChange(addPreset(from, p))
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <label className="locks-custom fine" htmlFor={`${idPrefix}-date`}>
        <span>
          <button
            type="button"
            className={`linkish${custom ? ' on' : ''}`}
            aria-pressed={custom}
            onClick={() => {
              setCustom(true)
              const start = text || toLocalInput(value ?? addPreset(from, LOCK_PRESETS[0]!))
              setText(start)
              onChange(fromLocalInput(start))
            }}
          >
            Custom date
          </button>
        </span>
        {custom && (
          <input
            id={`${idPrefix}-date`}
            type="datetime-local"
            value={text}
            min={toLocalInput(from + MIN_AHEAD_SECONDS)}
            onChange={(e) => {
              setText(e.target.value)
              onChange(fromLocalInput(e.target.value))
            }}
          />
        )}
      </label>
    </>
  )
}

/** Why a chosen unlock date cannot be used, or null. */
function dateProblem(t: number | null, from: number, now: number, maxSeconds: number): string | null {
  if (t === null) return 'Pick an unlock date.'
  if (t <= from) return from > now ? 'The new date must be later than the current one.' : 'The unlock date must be in the future.'
  if (t < now + MIN_AHEAD_SECONDS) return 'Pick a date at least 10 minutes ahead.'
  if (t > now + maxSeconds) return 'The unlock date can be at most 10 years from now.'
  return null
}

/**
 * The owner's own buttons on one of their locks: Withdraw once the date has passed (the tokens and the
 * storage deposit come back), Extend before or after (only to a later date).
 */
export function OwnLockActions({ lock, now, tx, onDone, maxSeconds = FALLBACK_MAX_SECONDS }: {
  /** `assetId` and `amount` as the screen shows them: the guard checks the lock's box on chain against them. */
  lock: { lockId: string; assetId: string; amount: string; unlockAt: number; lockedAt: number }
  now: number
  tx: Tx
  onDone?: () => void
  maxSeconds?: number
}) {
  const [extending, setExtending] = useState(false)
  const [until, setUntil] = useState<number | null>(null)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const due = now >= lock.unlockAt
  const from = Math.max(lock.unlockAt, now)
  const problem = dateProblem(until, lock.unlockAt, now, maxSeconds)
  const withdraw = async () => {
    const r = await tx.run('withdrawLock', { lockId: lock.lockId, assetId: lock.assetId })
    if (r) onDone?.()
  }
  const extend = async () => {
    if (until === null || problem !== null) return
    const r = await tx.run('extendLock', { lockId: lock.lockId, unlockAt: String(until), assetId: lock.assetId, amount: lock.amount })
    if (r) {
      setExtending(false)
      onDone?.()
    }
  }
  return (
    <div className="locks-own">
      {!extending && <VotePower asset={lock.assetId} until={lock.unlockAt} now={now} lockedAt={lock.lockedAt} />}
      <div className="locks-own-btns">
        {due && (
          <button type="button" className="btn btn-sm btn-brand" disabled={busy} onClick={() => void withdraw()}>
            Withdraw
          </button>
        )}
        <button type="button" className="btn btn-sm" disabled={busy} aria-expanded={extending} onClick={() => setExtending((v) => !v)}>
          Extend
        </button>
      </div>
      {extending && (
        <div className="locks-form">
          <p className="fine">A lock can only be extended to a later date, never shortened. Counted from {due ? 'now' : 'the current unlock date'}:</p>
          <DatePick from={from} value={until} onChange={setUntil} idPrefix={`ext-${lock.lockId}`} />
          {until !== null && problem === null && <p className="fine">New unlock date: {fmtUnlock(until)}</p>}
          {until !== null && problem === null && <VotePower asset={lock.assetId} until={until} now={now} lockedAt={lock.lockedAt} />}
          {until !== null && problem !== null && <p className="fine dn">{problem}</p>}
          <button type="button" className="btn btn-brand wide" disabled={busy || problem !== null} onClick={() => void extend()}>
            {busy ? PHASE_LABEL[tx.phase] : 'Extend the lock'}
          </button>
        </div>
      )}
    </div>
  )
}

/** The form that locks the connected wallet's tokens until a date. */
function LockForm({ asset, ticker, decimals, holding, config, tx, onDone }: {
  asset: string
  ticker: string
  decimals: number
  holding: bigint
  config: LockerConfig | null
  tx: Tx
  onDone: () => void
}) {
  const now = useNow()
  const [amount, setAmount] = useState('')
  const [until, setUntil] = useState<number | null>(() => addPreset(nowSec(), LOCK_PRESETS[0]!))
  const [ack, setAck] = useState(false)
  const maxSeconds = config?.maxLockSeconds !== undefined ? Number(config.maxLockSeconds) : FALLBACK_MAX_SECONDS
  const boxMbr = config?.lockBoxMbr !== undefined ? BigInt(config.lockBoxMbr) : DEFAULT_LOCK_BOX_MBR
  const optInCost = config?.optInCost !== undefined ? BigInt(config.optInCost) : DEFAULT_OPT_IN_COST
  const base = toBase(amount, decimals)
  const over = base > holding
  const problem = base === 0n ? 'Enter an amount to lock.' : over ? 'More than you have in your wallet.' : dateProblem(until, now, now, maxSeconds)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const unit = cleanLabel(ticker)

  const submit = async () => {
    if (problem !== null || !ack || until === null) return
    // the decimals go with the request so the guard can check them against the chain (lib/lockerGuard.ts)
    const r = await tx.run('lock', { assetId: asset, amount: base.toString(), unlockAt: String(until), decimals }, asset)
    if (r) {
      setAmount('')
      setAck(false)
      onDone()
    }
  }

  return (
    <div className="locks-form">
      <div className="pay">
        <span className="pay-top">
          <label htmlFor={`lock-amt-${asset}`} className="fine">
            Lock
          </label>
          <button type="button" className="linkish" onClick={() => setAmount(fromBase(holding, decimals))}>
            You have {fmtTokens(tokens(holding, decimals))}
          </button>
        </span>
        <span className="pay-row">
          <input id={`lock-amt-${asset}`} inputMode="decimal" placeholder="0" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} aria-label={`Amount of ${unit} to lock`} />
          <b>{unit}</b>
        </span>
      </div>
      <p className="fine locks-label">Locked until</p>
      <DatePick from={now} value={until} onChange={setUntil} idPrefix={`lock-${asset}`} />
      <dl className="quote">
        <dt>Unlocks</dt>
        <dd>{until !== null ? `${fmtUnlock(until)} (${fmtUntil(until, now)})` : '–'}</dd>
        <dt>Storage deposit</dt>
        <dd>{algo(boxMbr)}, returned at withdrawal</dd>
        <dt>First lock of a token</dt>
        <dd>+{algo(optInCost)} once, stays with the locker</dd>
        <dt>Network fee</dt>
        <dd>{tx.quote ? (tx.quote.sponsored ? 'paid by Qwoop' : algo(tx.quote.userFeeMicro)) : 'paid by Qwoop on most transactions'}</dd>
      </dl>
      {until !== null && problem === null && <VotePower asset={asset} until={until} now={now} />}
      <p className="warn-note fine">
        Nobody can unlock these tokens before the date: not you, not Qwoop, not anyone. The locker contract has no admin and cannot be changed. After the date, only this wallet can withdraw them.
      </p>
      <label className="locks-ack">
        <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
        <span>I understand the tokens stay locked until {until !== null ? fmtUnlock(until) : 'the date I pick'}, and that nobody can release them early.</span>
      </label>
      {problem !== null && base > 0n && <p className="fine dn">{problem}</p>}
      <button type="button" className="btn btn-brand wide" disabled={busy || problem !== null || !ack} onClick={() => void submit()}>
        {busy ? PHASE_LABEL[tx.phase] : base > 0n && !over ? `Lock ${fmtTokens(tokens(base, decimals))} ${unit}` : 'Lock tokens'}
      </button>
    </div>
  )
}

/**
 * The token page's locks (QwoopLocker): the share of the supply locked, every open lock (owner,
 * amount, until when), the owner's Withdraw and Extend, and the form a holder locks with. Shown only
 * when the build names the locker (lib/locker.ts LOCKER_ON).
 */
export function LocksPanel({ asset, ticker, rev }: { asset: string; ticker: string; rev?: string | null }) {
  const { activeAddress } = useWallet()
  const tx = useTx()
  const now = useNow()
  const [data, setData] = useState<AssetLocks | null | 'failed'>(null)
  const [config, setConfig] = useState<LockerConfig | null>(null)
  const [holding, setHolding] = useState<bigint | null | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [bump, setBump] = useState(0)
  // the token as the chain has it (decimals, clawback, freeze): the API's copy never sets a lock's amount
  const [chainFacts, setChainFacts] = useState<ChainAssetFacts | null | undefined>(undefined)
  const [factsFailed, setFactsFailed] = useState(false)

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setChainFacts(undefined)
    setFactsFailed(false)
    // a public node that does not answer is asked again a few times, 5 s apart
    const read = (left: number) =>
      void readAssetFacts(asset).then((f) => {
        if (!alive) return
        setChainFacts(f)
        if (f !== undefined || NETWORK === 'localnet') return
        if (left > 0) timer = setTimeout(() => read(left - 1), 5_000)
        else setFactsFailed(true)
      })
    read(3)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [asset])

  useEffect(() => {
    let alive = true
    lockerApi.asset(asset).then(
      (d) => alive && setData(d),
      () => alive && setData((v) => (v === null ? 'failed' : v)),
    )
    return () => {
      alive = false
    }
  }, [asset, rev, bump])

  useEffect(() => {
    lockerApi.config().then(setConfig, () => setConfig(null))
  }, [])

  // the wallet's own tokens: from the public node, else (LocalNet) from the API's positions
  useEffect(() => {
    if (!activeAddress) {
      setHolding(undefined)
      return
    }
    let alive = true
    void (async () => {
      let h = await readHolding(activeAddress, asset)
      if (h === undefined) {
        const p = await api.positions(activeAddress).catch(() => null)
        const row = p?.positions.find((x) => x.assetId === asset)
        h = row ? BigInt(row.wallet) : p ? null : undefined
      }
      if (alive) setHolding(h)
    })()
    return () => {
      alive = false
    }
  }, [activeAddress, asset, bump])

  // the indexer writes the lock a block or two after it lands: read again a little later
  const refresh = useCallback(() => {
    setBump((n) => n + 1)
    setTimeout(() => setBump((n) => n + 1), 4_000)
  }, [])

  // the vote's "Lock $QWOOP" and "Extend my lock" lead here
  useLandOnHash('locks', data !== null && data !== 'failed' && data.enabled)

  if (data === null) return null
  if (data === 'failed' || !data.enabled) return null

  // a new lock's amount uses the decimals read from the chain; only LocalNet (no public node) takes the API's
  const lockDecimals = NETWORK === 'localnet' ? (data.asset?.decimals ?? null) : chainFacts ? chainFacts.decimals : null
  // the list and the totals only display: the chain's decimals when read, else the API's (0 for a destroyed ASA)
  const decimals = lockDecimals ?? data.asset?.decimals ?? 0
  // the wallet's own locks first: theirs are the ones with something to do
  const mine = (l: { owner: string; withdrawnAt: string | number | null }) => (activeAddress !== null && l.owner === activeAddress && l.withdrawnAt === null ? 0 : 1)
  const locks = [...(data.locks ?? [])].sort((a, b) => mine(a) - mine(b))
  const unit = cleanLabel(ticker)
  const maxSeconds = config?.maxLockSeconds !== undefined ? Number(config.maxLockSeconds) : FALLBACK_MAX_SECONDS
  const facts = data.asset
  // either source saying so is enough to warn
  const clawback = Boolean(facts?.clawback || chainFacts?.clawback)
  const freeze = Boolean(facts?.freeze || chainFacts?.freeze)
  const defaultFrozen = Boolean(facts?.defaultFrozen || chainFacts?.defaultFrozen)
  // the locker (v2) refuses both: no lock form for such a token
  const refused = clawback || defaultFrozen
  // the share of the supply only once the token was read on chain (LocalNet has no public node) and the API checked the total
  const checkedOnChain = NETWORK === 'localnet' || (chainFacts !== undefined && chainFacts !== null)
  const showShare = !clawback && checkedOnChain && data.lockedTrusted !== false && data.lockedBps !== null && data.lockedBps !== undefined
  // never more than the whole supply, whatever the sum of the locks says
  const lockedBps = Math.min(Math.max(data.lockedBps ?? 0, 0), 10_000)
  const active = data.activeLocks ?? data.openLocks ?? 0
  const expired = data.expiredLocks ?? 0
  return (
    <section className="panel locks" id="locks" aria-label="Token locks">
      <div className="locks-head">
        <h2>Locks</h2>
        {/* with a clawback the creator could take locked tokens back, so no share of the supply is claimed; none before the chain check either */}
        {showShare && <b className="tnum">{fmtBps(lockedBps)} of supply locked</b>}
      </div>
      {clawback && (
        <p className="warn-note fine">
          This token has a clawback address: its creator can take tokens out of any account at any time. The locker does not accept it, so it cannot be locked here.
        </p>
      )}
      {!clawback && defaultFrozen && <p className="warn-note fine">This token is frozen by default. The locker does not accept it, so it cannot be locked here.</p>}
      <p className="fine">
        {active} active {active === 1 ? 'lock' : 'locks'} ·{' '}
        {data.totalLocked === null ? 'the amount in the locker could not be checked on chain right now' : `${fmtTokens(tokens(data.totalLocked ?? '0', decimals))} ${unit} locked`}
      </p>
      {expired > 0 && (
        <p className="fine">
          {expired} past {expired === 1 ? 'its' : 'their'} unlock date, not withdrawn yet ({fmtTokens(tokens(data.expiredLocked ?? '0', decimals))} {unit}): {expired === 1 ? 'it' : 'they'} can leave the locker at any moment, so {expired === 1 ? 'it is' : 'they are'} not counted as locked.
        </p>
      )}
      {freeze && (
        <p className="warn-note fine">
          This token has a freeze address: it can freeze the locker, and withdrawals then fail until it unfreezes. A lock cannot protect against that.
        </p>
      )}
      {facts?.qwoop && <p className="fine">Qwoop launches have no clawback and no freeze address, so nobody can reach into a lock.</p>}
      {locks.length > 0 && (
        <ul className="locks-list">
          {locks.map((l) => {
            const own = activeAddress === l.owner && l.withdrawnAt === null
            return (
              <li key={l.lockId} className="locks-row">
                <div className="locks-line">
                  <Creator address={l.owner} />
                  <b className="tnum">
                    {fmtTokens(tokens(l.amount, decimals))} {unit}
                  </b>
                </div>
                <p className="fine">
                  until <time dateTime={new Date(l.unlockAt * 1000).toISOString()}>{fmtUnlock(l.unlockAt)}</time> · {fmtUntil(l.unlockAt, now)}
                  {l.extended && <span className="tag">extended</span>}
                  {own && <span className="tag">yours</span>}
                </p>
                {own && <OwnLockActions lock={{ lockId: l.lockId, assetId: asset, amount: l.amount, unlockAt: l.unlockAt, lockedAt: l.createdAt }} now={now} tx={tx} onDone={refresh} maxSeconds={maxSeconds} />}
              </li>
            )
          })}
        </ul>
      )}
      {locks.length === 0 && <p className="fine">No tokens locked yet.</p>}
      {activeAddress && !refused && holding !== undefined && holding !== null && holding > 0n && (
        <>
          {!open ? (
            <button type="button" className="btn wide locks-open" onClick={() => setOpen(true)}>
              Lock tokens
            </button>
          ) : lockDecimals === null ? (
            <p className="fine">{chainFacts === null ? 'This token no longer exists on chain, so it cannot be locked.' : factsFailed ? 'The token could not be read from the chain. Reload the page to try again.' : 'Reading the token from the chain…'}</p>
          ) : (
            <LockForm asset={asset} ticker={ticker} decimals={lockDecimals} holding={holding} config={config} tx={tx} onDone={refresh} />
          )}
        </>
      )}
      {activeAddress && !refused && (holding === null || holding === 0n) && <p className="fine">Only tokens in your wallet can be locked. Tokens held on the curve can be moved to your wallet once the token graduates.</p>}
      <TxNote tx={tx} />
      <p className="fine">
        Locks are held by the QwoopLocker contract, immutable and without an admin. <Link href="/risks#locker">What a lock can and cannot guarantee</Link>
      </p>
    </section>
  )
}

