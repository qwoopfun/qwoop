'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useId, useState } from 'react'
import { isAlgorandAddress } from '@/lib/address'
import { type Positions, api } from '@/lib/api'
import { fmtAlgo, shortAddress } from '@/lib/format'
import { LOCKER_ON } from '@/lib/locker'
import { useAlgoBalance } from '@/lib/useAlgoBalance'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { AccountLocks } from './AccountLocks'
import { AccountTrades } from './AccountTrades'
import { Cashback } from './Cashback'
import { ControlOfWallet } from './ControlNote'
import { MyTokens, PositionsTable } from './MyTokens'
import { Name } from './Name'
import { PageHero } from './PageHero'
import { openWallet } from './Wallet'
import { WalletDot } from './WalletDot'

/** A wallet counts as funded for the first steps from this much spendable ALGO. */
const FUNDED_MICRO = 1_000_000n
/** Set once the connected wallet hid the first steps (it then sees the plain empty state). */
const STEPS_HIDDEN_KEY = 'qwoop.me.steps.hidden.v1'

/** A pasted address, cleaned: spaces out, upper case. Null when it is not a valid Algorand address. */
export function watchAddress(raw: string | null | undefined): string | null {
  const a = (raw ?? '').replace(/\s+/g, '').toUpperCase()
  return a !== '' && isAlgorandAddress(a) ? a : null
}

/**
 * /me (Neon's review, 18 Dec, item 8): the connected wallet's tokens; without a wallet, three first
 * steps and a watch-only view of any address (?watch=ADDRESS). Watching reads the same public data as a
 * profile and never loads a signing action: no claim, no withdraw, no cancel.
 */
export function MeView() {
  const sp = useSearchParams()
  const raw = sp.get('watch')
  const watch = watchAddress(raw)
  const { activeAddress } = useWallet()

  if (watch) return <WatchView address={watch} />
  return (
    <>
      <WalletPreload />
      <MeHero address={activeAddress ?? null} />
      {raw !== null && (
        <p className="fine dn me-bad" role="alert">
          That is not an Algorand address. Paste the 58 characters of the address you want to watch.
        </p>
      )}
      {activeAddress ? (
        <>
          <Cashback />
          <MyTokens steps={<FirstSteps address={activeAddress} />} />
          <ControlOfWallet address={activeAddress} />
        </>
      ) : (
        <FirstSteps address={null} />
      )}
      <WatchForm initial={raw ?? ''} />
    </>
  )
}

/** /me claims and locks: the wallet stack loads once the page has settled (lib/wallet.ts); never while watching. */
function WalletPreload() {
  useWalletPreload()
  return null
}

/** Paste any address and look at it, read-only. */
export function WatchForm({ initial = '' }: { initial?: string }) {
  const id = useId()
  const router = useRouter()
  const [value, setValue] = useState(initial)
  const [bad, setBad] = useState(false)
  return (
    <form
      className="watch-form"
      onSubmit={(e) => {
        e.preventDefault()
        const a = watchAddress(value)
        if (a === null) return setBad(true)
        router.push(`/me?watch=${a}`)
      }}
    >
      <label htmlFor={id} className="watch-title">
        Watch any wallet
      </label>
      <p className="fine">Paste an Algorand address to see its tokens, trades and locks. Read-only: nothing to connect, nothing to sign.</p>
      <div className="watch-row">
        <input
          id={id}
          className="watch-input"
          placeholder="Algorand address"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={80}
          value={value}
          aria-invalid={bad || undefined}
          aria-describedby={bad ? `${id}-err` : undefined}
          onChange={(e) => {
            setValue(e.target.value)
            setBad(false)
          }}
        />
        <button type="submit" className="btn btn-brand">
          Watch
        </button>
      </div>
      {bad && (
        <p className="fine dn" id={`${id}-err`} role="alert">
          That is not an Algorand address.
        </p>
      )}
    </form>
  )
}

/** The head of /me: the connected wallet and its spendable ALGO, read live; without a wallet, what the page is for. */
function MeHero({ address }: { address: string | null }) {
  const { spendable } = useAlgoBalance()
  if (!address)
    return (
      <PageHero
        art="me"
        kicker="Your wallet"
        title="Your tokens"
        sub="Connect a wallet to see your Qwoop tokens, your cashback, your locks and your orders in one place. Or watch any address, read-only, below."
      />
    )
  return (
    <PageHero
      art="me"
      kicker="Connected"
      live={spendable !== null}
      title="Your tokens"
      sub="Every Qwoop token in this wallet, your cashback, locks and orders, read from the chain."
      figures={[
        { k: 'Wallet', v: shortAddress(address), note: <Link prefetch={false} href={`/u/${address}`}>Your public profile</Link> },
        { k: 'Spendable ALGO', v: spendable === null ? '…' : fmtAlgo(Number(spendable) / 1e6), note: 'what you can send or trade now' },
      ]}
    />
  )
}

/** One wallet's public picture, read-only: positions, locks and trades. Nothing on it can sign or send. */
function WatchView({ address }: { address: string }) {
  const [pos, setPos] = useState<Positions | null | 'failed'>(null)
  useEffect(() => {
    let alive = true
    setPos(null)
    api.positions(address).then(
      (p) => alive && setPos(p),
      () => alive && setPos('failed'),
    )
    return () => {
      alive = false
    }
  }, [address])

  return (
    <>
      <PageHero art="me" kicker="Watching · read-only" title="Watching a wallet" sub="The public picture of one wallet: its Qwoop tokens, locks and trades. Nothing on this page can sign or send." />
      <div className="watch-bar">
        <WalletDot address={address} />
        <span className="watch-who">
          <b>
            <Name address={address} />
          </b>
          <span className="mut tnum" title={address}>
            {shortAddress(address)}
          </span>
        </span>
        <span className="watch-ro" title="This page only reads public data: nothing on it can sign or send">
          Read-only
        </span>
        <Link prefetch={false} href={`/u/${address}`} className="pc-link">
          Profile
        </Link>
        <Link href="/me" className="pc-link">
          Stop
        </Link>
      </div>
      {pos === null ? (
        <p className="empty">Loading…</p>
      ) : pos === 'failed' ? (
        <p className="empty" role="alert">
          Can&apos;t reach the Qwoop API right now.
        </p>
      ) : pos.positions.length === 0 && pos.windowDeposits.length === 0 ? (
        <p className="empty none" data-glyph="wallet">No Qwoop tokens in this wallet.</p>
      ) : (
        <PositionsTable pos={pos} />
      )}
      {LOCKER_ON && <AccountLocks address={address} me={false} />}
      <ControlOfWallet address={address} mine={false} />
      <h2 className="watch-h">Trades</h2>
      <AccountTrades address={address} />
    </>
  )
}

/**
 * The first steps for a new wallet (Neon's review, item 8 and A4): a wallet, ALGO in it, a first token.
 * Each step says what it costs in plain words; a done step shows a check. A connected wallet can hide them.
 */
export function FirstSteps({ address }: { address: string | null }) {
  const { spendable } = useAlgoBalance()
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    try {
      setHidden(address !== null && localStorage.getItem(STEPS_HIDDEN_KEY) === '1')
    } catch {
      // storage off: the steps show
    }
  }, [address])
  if (hidden) {
    return (
      <p className="empty">
        No Qwoop tokens in this wallet yet. <Link href="/coins">See the coins</Link>.
      </p>
    )
  }
  const hide = () => {
    setHidden(true)
    try {
      localStorage.setItem(STEPS_HIDDEN_KEY, '1')
    } catch {
      // it stays hidden for this visit
    }
  }
  const funded = spendable !== null && spendable >= FUNDED_MICRO
  const done = [address !== null, address !== null && funded, false]
  const active = done.indexOf(false)
  const steps = [
    {
      title: 'Connect a wallet',
      text: 'Pera on your phone or Lute in your browser. Falcon accounts in Pera work too.',
      action: address ? null : (
        <button type="button" className="btn btn-brand fs-act" onClick={openWallet}>
          Connect
        </button>
      ),
    },
    {
      title: 'Add some ALGO',
      text: 'Buy ALGO on an exchange and send it here, or swap in from another chain.',
      action: (
        <Link href="/fund" className={`btn fs-act ${active === 1 ? 'btn-brand' : 'btn-soft'}`}>
          Fund
        </Link>
      ),
    },
    {
      title: 'Buy a first token',
      text: 'Each token you hold keeps 0.1 ALGO aside, back when you empty it. We pay the network fee on most trades.',
      action: (
        <Link href="/coins" className={`btn fs-act ${active === 2 ? 'btn-brand' : 'btn-soft'}`}>
          Browse coins
        </Link>
      ),
    },
  ]
  return (
    <section className="first-steps" aria-labelledby="fs-h">
      <div className="fs-head">
        <h2 id="fs-h">{address ? 'No Qwoop tokens here yet. Start in three steps' : 'New here? Start in three steps'}</h2>
        {address && (
          <button type="button" className="linkish" onClick={hide}>
            Hide
          </button>
        )}
      </div>
      <ol className="fs-grid">
        {steps.map((s, i) => (
          <li key={s.title} className={`fs-step${done[i] ? ' is-done' : ''}${i === active ? ' is-next' : ''}`} aria-current={i === active ? 'step' : undefined}>
            <span className="fs-n" aria-hidden>
              {done[i] ? (
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 8.5l3 3 6-7" />
                </svg>
              ) : (
                i + 1
              )}
            </span>
            <b className="fs-title">
              {s.title}
              {done[i] && <span className="sr-only"> (done)</span>}
            </b>
            <p className="fs-text">{s.text}</p>
            {!done[i] && s.action}
          </li>
        ))}
      </ol>
    </section>
  )
}
