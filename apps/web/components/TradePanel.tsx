'use client'

import { flushSync } from 'react-dom'
import { Icon } from './Icon'
import * as C from '@qwoop/curve'
import { cleanLabel, windowClaimHold } from '@qwoop/market'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { useTradePrefill } from '@/lib/tradePrefill'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { NETWORK, type Positions, api, micro, quoteErrorText } from '@/lib/api'
import type { ChainCurve, ChainWindowShare } from '@/lib/chain'
import { fmtAlgo, fmtTokens } from '@/lib/format'
import { findLaunch } from '@/lib/launch'
import { TERMINAL_FEE_BPS, poolBuyInput, poolSellNet } from '@/lib/market'
import { decimalToMicro, shareOf, useSwapSettings } from '@/lib/useSwapSettings'
import { maxBuyText, useAlgoBalance } from '@/lib/useAlgoBalance'
import { ORDERS_ON } from '@/lib/orders'
import { onDockSide } from '@/lib/tradeDock'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useFeedState } from '@/lib/liveFeed'
import { VEST_CLOCK_MARGIN_S, type VestingTerms, freeInApp, shareVesting, vestingWords } from '@/lib/vesting'
import type { Stage } from '@/lib/view'
import { Label, NotOfficial } from './NotOfficial'
import { PresetRow, TradeHead } from './SwapSettings'
import { ConnectButton, useIsFalcon } from './Wallet'
import { ShareBuy } from './ShareBuy'
import { FirstTradeHint, NoAlgo } from './TradeHints'
import { PosStrip, YourPosition } from './YourPosition'

interface Props {
  readonly launchId: string
  /** The launch's factory: launch ids repeat across factories, so every request names both. */
  readonly factoryAppId: string
  readonly ticker: string
  /** The token's name, for the "not the official X" mark. */
  readonly name?: string | undefined
  /** The ASA id, so the one official token is not marked. */
  readonly asset?: string | undefined
  readonly stage: Stage
  readonly graduating: boolean
  /** A complete curve that never graduated: sells reopen at this time (unix seconds). */
  readonly exitOpensAt?: number | null | undefined
  readonly creator: string
  readonly creatorFees: number
  readonly realAlgo: string
  readonly tokenReserve: string
  /** Seconds left in the Window (null outside it): at 0 deposits stop before the chain says so. */
  readonly windowLeft: number | null
  /** The indexed round the page data comes from: positions reload when it moves. */
  readonly rev: string | null
  /** qwoop-factory/2: how the Window shares vest (from the API); null or absent: they do not (1.1). */
  readonly vesting?: VestingTerms | null
  /** Called after a confirmed transaction, so the page reloads its data. */
  readonly onDone: () => void
}

const toMicro = decimalToMicro
/** Balances arrive as integer strings; a malformed one reads as nothing to sell instead of breaking the page. */
const big = (v: string) => {
  try {
    return BigInt(v)
  } catch {
    return 0n
  }
}

/** The pool estimate, net of the Terminal fee, with that fee in ALGO, tied to the side and amount it was asked for. */
type PoolQuote = { readonly key: string; readonly out: number; readonly fee: number } | null
// the Window cap per wallet, written out in full (329.828901): a rounded figure would be just above it and refused
const CAP_MICRO = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
const CAP_TEXT = (Number(CAP_MICRO) / 1e6).toString()
/** A quote that does not answer in this time counts as failed (the panel shows Retry). */
const QUOTE_TIMEOUT_MS = 8_000
/** After a failed quote the panel asks again on its own this often, until one arrives. */
const QUOTE_RETRY_MS = 10_000

const fmtDate = (t: number) => new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** Deposit in the Window, buy and sell on the curve or the pool, claim: one wallet signature each. */
export function TradePanel({ launchId, factoryAppId, ticker, name = '', asset, stage, graduating, exitOpensAt = null, creator, creatorFees, realAlgo, tokenReserve, windowLeft, rev, vesting = null, onDone }: Props) {
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  // this panel signs: the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  const tx = useTx()
  // the live feed's health (D3): with no block for 15 s the numbers on screen may be old
  const feed = useFeedState()
  const { settings, save, slippageBps } = useSwapSettings()
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('50')
  // a link with the trade filled in (?side=buy&amount=25): the box shows it, nothing is sent
  useTradePrefill((p) => {
    setSide(p.side)
    setAmount(p.amount)
  })
  const [thesis, setThesis] = useState('')
  // the last confirmed buy, for its share card; the next trade replaces it
  const [shareTx, setShareTx] = useState<string | null>(null)
  const [pos, setPos] = useState<Positions | null>(null)
  // the wallet's spendable ALGO, shown on the paying side (a buy or a Window deposit)
  const { spendable, reload: reloadAlgo } = useAlgoBalance(rev)
  const [posFailed, setPosFailed] = useState(false)
  const [poolQuote, setPoolQuote] = useState<PoolQuote>(null)
  const [poolError, setPoolError] = useState<string | null>(null)
  const [poolLoading, setPoolLoading] = useState(false)
  const [poolTry, setPoolTry] = useState(0)
  // the way out: 30 days after the curve filled without graduating, sells (only sells) reopen on the curve
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    if (!graduating || exitOpensAt === null) return
    const t = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000)
    return () => clearInterval(t)
  }, [graduating, exitOpensAt])
  const exitOpen = graduating && exitOpensAt !== null && nowSec >= exitOpensAt
  useEffect(() => {
    if (exitOpen) setSide('sell')
  }, [exitOpen])

  const loadPositions = useCallback(() => {
    if (!activeAddress) return setPos(null)
    api
      .positions(activeAddress)
      .then((p) => {
        setPos(p)
        setPosFailed(false)
      })
      .catch(() => setPosFailed(true))
  }, [activeAddress])
  // again on every new indexed round: claims open, balances change, the Window settles
  useEffect(loadPositions, [loadPositions, rev])

  // a new amount or side starts a new trade: the last one's message goes away
  const { reset, phase } = { reset: tx.reset, phase: tx.phase }
  useEffect(() => {
    if (phase === 'error' || phase === 'done') reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, side])

  const ref = useMemo(() => ({ factoryAppId, launchId }), [factoryAppId, launchId])
  const mine = findLaunch(pos?.positions, ref)
  const deposit = findLaunch(pos?.windowDeposits, ref)
  // a held Window claim (packages/market holds.ts): the site waits until the date, the share stays in the contract
  const held = deposit ? windowClaimHold(BigInt(factoryAppId), BigInt(launchId)) : null

  // qwoop-factory/2: the wallet's Window share vests. Its state comes from the chain (the curve box and
  // the share box, the same state the factory reads), and only for a wallet with a stake in this launch
  const staked = Boolean(deposit) || mine !== undefined
  const [vestState, setVestState] = useState<{ curve: ChainCurve; box: ChainWindowShare | null } | null>(null)
  const loadVesting = useCallback(() => {
    if (vesting === null || !activeAddress || !staked || stage === 'window') return setVestState(null)
    let live = true
    const f = BigInt(factoryAppId)
    const id = BigInt(launchId)
    // lib/chain.ts decodes with algosdk: it loads here, for a staked wallet, not with the page
    import('@/lib/chain')
      .then(({ readCurve, readWindowShare }) => Promise.all([readCurve(NETWORK, f, id), readWindowShare(NETWORK, f, id, activeAddress)]))
      .then(([curve, box]) => live && setVestState({ curve, box }))
      .catch(() => live && setVestState(null))
    return () => {
      live = false
    }
  }, [vesting, activeAddress, staked, stage, factoryAppId, launchId])
  useEffect(loadVesting, [loadVesting, rev])
  const vest = vestState?.box ? shareVesting(vestState.curve, vestState.box, nowSec) : null
  // what may be signed for now: a little behind the browser's clock, never ahead of the block's
  const vestSafe = vestState?.box ? shareVesting(vestState.curve, vestState.box, nowSec - VEST_CLOCK_MARGIN_S) : null
  // the unlock moves with time: the panel's clock ticks while part of the share is still locked
  const stillVesting = vest !== null && vest.locked > 0n
  useEffect(() => {
    if (!stillVesting) return
    const t = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000)
    return () => clearInterval(t)
  }, [stillVesting])

  // tokens the user can sell: in the app on the curve, in the wallet on the pool
  // after the exit opens the creator can also sell the locked tokens of the first buy (the contract takes them first)
  const lockedSellable = exitOpen && mine && activeAddress === creator ? big(mine.locked) : 0n
  // on the curve a vesting launch sells only the unlocked part of the Window share (plus any balance)
  const inAppFree = vesting !== null ? freeInApp(mine ? big(mine.inApp) : 0n, vestSafe) : mine ? big(mine.inApp) : 0n
  const sellMicro = stage === 'graduated' ? (mine ? big(mine.wallet) : 0n) : inAppFree + lockedSellable
  // after graduation: what claimTokens sends now (on a vesting launch, without the part still locked)
  const claimMicro = mine === undefined && vestSafe === null ? 0n : vesting !== null ? inAppFree + (mine ? big(mine.locked) : 0n) : mine ? big(mine.claimable) : 0n
  const sellable = Number(sellMicro) / 1e6

  const state: C.CurveState = useMemo(() => ({ realAlgo: BigInt(realAlgo), tokenReserve: BigInt(tokenReserve) }), [realAlgo, tokenReserve])
  const quote = useMemo(() => {
    const m = toMicro(amount)
    if (m === 0n) return null
    try {
      if (stage === 'window') {
        const cap = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
        return { kind: 'deposit' as const, over: m > cap, under: m < C.MIN_WINDOW_DEPOSIT }
      }
      if (stage === 'graduated') return { kind: 'pool' as const }
      if (side === 'buy') {
        const q = C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, state, m)
        return { kind: 'buy' as const, out: Number(q.tokensOut) / 1e6, fee: Number(q.fee.creator + q.fee.platform + q.fee.liquidity) / 1e6, refund: Number(q.refund) / 1e6 }
      }
      const q = C.quoteSell(C.DEFAULT_PARAMS, C.DEFAULT_FEES, state, m, { exitOpen })
      return { kind: 'sell' as const, out: Number(q.algoOut) / 1e6, fee: Number(q.fee.creator + q.fee.platform + q.fee.liquidity) / 1e6 }
    } catch {
      return null
    }
  }, [amount, side, stage, state, exitOpen])

  // on the pool the estimate comes from the API (the last indexed reserves), again on every new round;
  // a failed or slow answer shows an error with Retry, and the panel keeps asking until one arrives.
  // The API's estimate is the bare swap: the Terminal fee comes off here, off the ALGO given on a buy
  // (so the swap is asked for the rest) and off the ALGO paid out on a sell
  const poolKey = `${side}:${toMicro(amount)}`
  useEffect(() => {
    if (stage !== 'graduated') return
    const m = toMicro(amount)
    if (m === 0n) {
      setPoolQuote(null)
      setPoolError(null)
      setPoolLoading(false)
      return
    }
    const key = `${side}:${m}`
    const buyIn = poolBuyInput(m)
    let live = true
    const ctrl = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    setPoolLoading(true)
    const t = setTimeout(() => {
      timeout = setTimeout(() => ctrl.abort(new DOMException('The quote took too long', 'TimeoutError')), QUOTE_TIMEOUT_MS)
      api
        .poolQuote(ref, side, (side === 'buy' ? buyIn.swapIn : m).toString(), ctrl.signal)
        .then((r) => {
          if (!live) return
          if (r.amountOut == null) throw new Error('empty_quote')
          const net = side === 'buy' ? { out: BigInt(r.amountOut), fee: buyIn.fee } : poolSellNet(BigInt(r.amountOut))
          setPoolQuote({ key, out: Number(net.out) / 1e6, fee: Number(net.fee) / 1e6 })
          setPoolError(null)
        })
        .catch((e: unknown) => {
          if (!live) return
          setPoolQuote((q) => (q?.key === key ? null : q))
          setPoolError(quoteErrorText(e))
        })
        .finally(() => {
          clearTimeout(timeout)
          if (live) setPoolLoading(false)
        })
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
      clearTimeout(timeout)
      ctrl.abort()
    }
  }, [amount, side, stage, ref, rev, poolTry])
  // after a failure, ask again on its own
  useEffect(() => {
    if (poolError === null || poolLoading) return
    const t = setTimeout(() => setPoolTry((n) => n + 1), QUOTE_RETRY_MS)
    return () => clearTimeout(t)
  }, [poolError, poolLoading])
  const poolOut = poolQuote?.key === poolKey ? poolQuote.out : null
  const poolFee = poolQuote?.key === poolKey ? poolQuote.fee : null
  // on the pool, trading needs an estimate for exactly this side and amount
  const noPoolQuote = stage === 'graduated' && (poolOut === null || poolError !== null)

  const done = async (r: unknown) => {
    if (r) {
      setThesis('')
      loadPositions()
      reloadAlgo()
      onDone()
    }
  }

  const submit = async () => {
    const m = toMicro(amount)
    if (m === 0n) return
    const note = thesis.trim() ? { thesis: thesis.trim() } : {}
    const common = { launchId, factoryAppId, falcon, ...note }
    const label = cleanLabel(ticker)
    if (stage === 'window') return done(await tx.run('deposit', { ...common, amount: m.toString() }, asset, { title: `Deposit: ${amount} ALGO in the ${label} Window` }))
    setShareTx(null)
    if (side === 'buy') {
      const r = await tx.run('buy', { ...common, algoIn: m.toString(), slippageBps }, asset, { title: `Buy ${label} with ${amount} ALGO` })
      if (r) setShareTx(r.txid)
      return done(r)
    }
    return done(await tx.run('sell', { ...common, tokensIn: m.toString(), slippageBps }, asset, { title: `Sell ${amount} ${label}` }))
  }

  const claim = async (method: 'claimWindow' | 'claimTokens' | 'claimCreatorFees') => done(await tx.run(method, { launchId, factoryAppId, falcon }, asset))

  const risks = (
    <p className="fine panel-risks">
      <Link href="/risks">Risks</Link> · tokens can go to zero.
    </p>
  )

  // the phone's Buy / Sell dock (lib/tradeDock): subscribed before the early return below, set further down
  const dockRef = useRef<(s: 'buy' | 'sell', focus: boolean) => void>(() => undefined)
  useEffect(() => onDockSide((s, focus) => dockRef.current(s, focus)), [])
  const amountRef = useRef<HTMLInputElement>(null)

  if (graduating && !exitOpen) {
    return (
      <aside className="panel buy">
        <NotOfficial ticker={ticker} name={name} asset={asset} creator={creator} factoryAppId={factoryAppId} long />
        <p className="buy-lead">The curve is full. Trading moves to Tinyman v2 in a few blocks, with the liquidity locked forever. Anyone can trigger the graduation; our keeper does it within seconds.</p>
        {tx.phase === 'done' && tx.result && (
          // a buy that filled the curve (or landed just before): it went through, any ALGO above the cap came back
          <p className="fine up" role="status">
            Your trade went through{tx.result.round ? ` in block ${tx.result.round}` : ''}. If it filled the curve, the ALGO above what the curve could take came back to you in the same transaction. Your tokens are yours; they move with the token to Tinyman.
          </p>
        )}
        {tx.phase === 'error' && tx.error && (
          <p className="fine dn" role="alert">
            {tx.error}
          </p>
        )}
        {activeAddress && mine && <YourPosition p={mine} ticker={ticker} />}
        {exitOpensAt !== null && (
          <p className="fine">
            If it never graduates, sells reopen on the curve on <time dateTime={new Date(exitOpensAt * 1000).toISOString()}>{fmtDate(exitOpensAt)}</time>. Nobody can keep your tokens locked.
          </p>
        )}
        {risks}
      </aside>
    )
  }

  // the ticker as shown: bidi controls and zero-width characters out (the warning above reads the raw one)
  const shown = cleanLabel(ticker)
  const unit = stage === 'window' || side === 'buy' ? 'ALGO' : shown
  const outUnit = stage === 'window' ? shown : side === 'buy' ? shown : 'ALGO'
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const closing = stage === 'window' && windowLeft !== null && windowLeft <= 0
  const bad = (quote?.kind === 'deposit' && (quote.over || quote.under)) || closing
  // unknown positions (the API did not answer) never read as "more than you have"
  const overBalance = side === 'sell' && stage !== 'window' && !posFailed && pos !== null && toMicro(amount) > sellMicro
  const selling = side === 'sell' && stage !== 'window'
  const amountMicro = toMicro(amount)
  // the chip whose amount is in the field lights up
  const activeBuy = settings.buy.findIndex((v) => amountMicro > 0n && toMicro(String(v)) === amountMicro)
  const activeSell = sellMicro > 0n ? settings.sell.findIndex((p) => amountMicro > 0n && toMicro(shareOf(sellMicro, p)) === amountMicro) : -1
  const switchSide = (s: 'buy' | 'sell') => {
    // ALGO in one tab, tokens in the other: the old number means something else, so the field starts empty
    if (s !== side) setAmount('')
    setSide(s)
  }
  // the phone's Buy / Sell dock: switch to the side it asks for (not in the Window, and only Sell while the way out is open)
  // and the keyboard's B / S: never while a trade is being signed, never to a side this stage does not have
  // (in the Window B means the deposit), and the amount is selected so typing replaces it instead of adding to it
  dockRef.current = (s: 'buy' | 'sell', focus: boolean) => {
    if (busy) return
    if (stage === 'window' ? s === 'sell' : exitOpen && s === 'buy') return
    if (stage !== 'window') flushSync(() => switchSide(s))
    if (focus) {
      amountRef.current?.focus()
      amountRef.current?.select()
    }
  }
  // the creator's first buy is made in the launch transaction, before the Window: the factory refuses the creator's deposits
  const creatorWindow = stage === 'window' && activeAddress != null && activeAddress === creator
  // a wallet with less than 0.1 ALGO free cannot pay for anything here: it gets its address and /fund instead
  const noAlgo = spendable !== null && spendable < 100_000n && !selling
  const action = closing ? 'The Window is closing…' : creatorWindow ? 'You launched this token' : stage === 'window' ? 'Deposit' : side === 'buy' ? `Buy ${shown}` : `Sell ${shown}`
  const isCreator = activeAddress === creator

  return (
    <aside className="panel buy">
      <NotOfficial ticker={ticker} name={name} asset={asset} creator={creator} factoryAppId={factoryAppId} long />
      <p className="buy-lead">
        {stage === 'window'
          ? 'The Window is open. Deposit now and you pay the same price as every other depositor who joins before it closes.'
          : exitOpen
            ? 'The curve filled but never graduated, so the way out is open: you can sell back to the curve. Buys stay closed, and graduation can still happen.'
            : stage === 'graduated'
              ? 'Graduated: trading on its Tinyman v2 pool, where the liquidity is locked forever.'
            : 'On the bonding curve. When it fills, trading moves to Tinyman v2 with the liquidity locked.'}
      </p>
      {stage === 'graduated' && asset !== undefined && (
        // limit orders and the full chart live on the Terminal page only: one compact link (Neon, 18 Dec: a wide button above Buy/Sell was noise)
        <p className="term-link">
          <Link href={`/m/${asset}`}>{ORDERS_ON ? 'Limit orders and full chart' : 'Full chart and trades'} in the Terminal ↗</Link>
        </p>
      )}
      {creatorWindow && (
        <p className="fine" role="status">
          You launched this token, so you cannot deposit in its Window. A creator can only buy before the Window, in the launch transaction, and any such buy stays locked until graduation.
        </p>
      )}
      {activeAddress && mine && <PosStrip p={mine} ticker={ticker} />}
      {stage === 'curve' && !exitOpen && mine && activeAddress === creator && big(mine.locked) > 0n && (
        // the balance above and "You have 0" below disagree for a creator unless this is said
        <p className="fine warn-line" role="status">
          You launched this token. Your first buy, {fmtTokens(Number(big(mine.locked)) / 1e6)} {shown}, is locked: you cannot sell or claim it until the token graduates. If its curve never fills, it stays locked permanently.{' '}
          <Link href="/docs">Rules</Link>
        </p>
      )}
      {activeAddress && noAlgo && <NoAlgo address={activeAddress} />}
      {activeAddress && !mine && !noAlgo && <FirstTradeHint where={stage === 'window' ? 'window' : stage === 'graduated' ? 'pool' : 'curve'} />}
      <TradeHead side={side} onSide={stage !== 'window' && !exitOpen ? switchSide : null} disabled={busy} title={exitOpen ? 'Sell' : 'Window deposit'} settings={settings} onSave={save} />
      <div className="pay">
        <span className="pay-top">
          <label htmlFor={`amt-${factoryAppId}-${launchId}`} className="fine">
            {stage === 'window' ? 'Deposit' : side === 'buy' ? 'Pay' : 'Sell'}
          </label>
          {selling && activeAddress && pos !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(shareOf(sellMicro, 100))}>
              You have {fmtTokens(sellable)}
            </button>
          ) : stage === 'window' ? (
            <span className="pay-meta">
              {activeAddress && spendable !== null && <span className="fine">You have {fmtAlgo(Number(spendable) / 1e6)} ALGO</span>}
              <button type="button" className="linkish" onClick={() => setAmount(activeAddress && spendable !== null ? maxBuyText(spendable, CAP_MICRO) : CAP_TEXT)}>
                Max
              </button>
            </span>
          ) : activeAddress && spendable !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(maxBuyText(spendable))} title="Fills your balance minus 0.2 ALGO kept for network fees and the token opt-in">
              You have {fmtAlgo(Number(spendable) / 1e6)} ALGO
            </button>
          ) : (
            <span className="fine" aria-hidden="true">
              Enter amount
            </span>
          )}
        </span>
        <span className="pay-row">
          <input ref={amountRef} id={`amt-${factoryAppId}-${launchId}`} inputMode="decimal" placeholder="0" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} aria-label={`Amount in ${unit}`} />
          <b>{unit}</b>
        </span>
      </div>
      {selling ? (
        <PresetRow values={settings.sell} kind="pct" active={activeSell < 0 ? null : activeSell} disabled={busy || !activeAddress || pos === null || sellMicro === 0n} onPick={(p) => setAmount(shareOf(sellMicro, p))} />
      ) : (
        <PresetRow values={settings.buy} kind="algo" active={activeBuy < 0 ? null : activeBuy} disabled={busy} onPick={(v) => setAmount(String(v))} />
      )}
      <div className="receive">
        <span className="fine">You receive{stage !== 'window' ? ' (about)' : ''}</span>
        <b className="tnum" aria-busy={quote?.kind === 'pool' && poolLoading ? true : undefined}>
          {quote?.kind === 'buy' && `${fmtTokens(quote.out)} ${outUnit}`}
          {quote?.kind === 'sell' && `${fmtAlgo(quote.out)} ${outUnit}`}
          {quote?.kind === 'deposit' && `your share of ${outUnit}`}
          {quote?.kind === 'pool' && (poolOut !== null ? (side === 'buy' ? `${fmtTokens(poolOut)} ${shown}` : `${fmtAlgo(poolOut)} ALGO`) : poolError !== null ? 'no quote' : '…')}
          {quote === null && '0'}
        </b>
      </div>
      {quote?.kind === 'buy' && quote.refund > 0 && (
        <p className="fine warn-line" role="status">
          This buy fills the curve: you get the last {fmtTokens(quote.out)} {shown}, {fmtAlgo(quote.refund)} ALGO comes back in the same transaction, and the token graduates to Tinyman right after.
        </p>
      )}
      {quote?.kind === 'pool' && poolError !== null && (
        <p className="fine dn quote-err" role="alert">
          <span>No quote: {poolError}</span>
          <button type="button" className="linkish" disabled={poolLoading} onClick={() => setPoolTry((n) => n + 1)}>
            {poolLoading ? 'Retrying…' : 'Retry'}
          </button>
        </p>
      )}
      <dl className="quote">
        {quote?.kind === 'deposit' && (
          <>
            <dt>Price</dt>
            <dd>same for every depositor</dd>
            <dt>Per wallet</dt>
            <dd className={bad ? 'dn' : ''}>0.1 to {CAP_TEXT} ALGO</dd>
            {vesting !== null && (
              <>
                <dt>Unlock</dt>
                <dd>
                  {vesting.instantBps / 100}% at the close, the rest over {vesting.seconds / 3600} h
                </dd>
              </>
            )}
          </>
        )}
        {(quote?.kind === 'buy' || quote?.kind === 'sell') && (
          <>
            <dt>Fee (1%)</dt>
            <dd>{fmtAlgo(quote.fee)} ALGO</dd>
          </>
        )}
        {quote?.kind === 'pool' && poolFee !== null && (
          <>
            <dt>Qwoop fee ({Number(TERMINAL_FEE_BPS) / 100}%)</dt>
            <dd>{fmtAlgo(poolFee)} ALGO</dd>
          </>
        )}
        {quote?.kind === 'buy' && quote.refund > 0 && (
          <>
            <dt>Refund</dt>
            <dd>{fmtAlgo(quote.refund)} ALGO (curve fills up)</dd>
          </>
        )}
        {stage !== 'window' && (
          <>
            <dt>Max slippage</dt>
            <dd>
              {slippageBps / 100}%{settings.slippagePct === null ? ' (auto)' : ''}
            </dd>
          </>
        )}
        <dt>Network fee</dt>
        <dd className="fee-dd">
          {(!tx.quote || tx.quote.sponsored) && <Icon name="nogas" size={14} />}
          {tx.quote ? (tx.quote.sponsored ? 'paid by Qwoop' : `${fmtAlgo(micro(tx.quote.userFeeMicro))} ALGO`) : 'paid by Qwoop on most trades'}
        </dd>
      </dl>
      {(stage !== 'window' ? side === 'buy' : true) && (
        // the note is optional: folded behind one line until asked for (open while it holds text)
        <details className="thesis-in" open={thesis !== '' ? true : undefined}>
          <summary className="fine">+ Add a note (optional, public, on chain)</summary>
          <textarea value={thesis} maxLength={280} rows={2} onChange={(e) => setThesis(e.target.value)} placeholder={stage === 'window' ? 'Why you are in at the start' : 'Why you are buying'} aria-label="Your note" />
        </details>
      )}
      {feed.active && feed.health === 'paused' && stage !== 'window' && (
        <p className="fine warn-line" role="status">
          Live data is paused, so the price shown may be old. A trade is still quoted fresh on chain when you sign, within your slippage limit.
        </p>
      )}
      {activeAddress ? (
        <button className="btn btn-brand wide" disabled={busy || quote === null || bad || overBalance || noPoolQuote || creatorWindow} onClick={() => void submit()}>
          {busy ? PHASE_LABEL[tx.phase] : overBalance ? 'More than you have' : quote?.kind === 'pool' && poolError !== null ? 'No quote yet' : action}
        </button>
      ) : (
        <>
          <ConnectButton label="Connect a wallet to trade" />
          <p className="fine center">Your keys never leave your wallet.</p>
        </>
      )}
      {tx.phase === 'error' && tx.error && (
        <p className="fine dn" role="alert">
          {tx.error}
        </p>
      )}
      {activeAddress && shareTx && <ShareBuy txid={shareTx} ticker={ticker} />}
      {activeAddress && mine && <YourPosition p={mine} ticker={ticker} />}
      {risks}

      {activeAddress && vesting !== null && stage !== 'window' && vest !== null && vest.share > 0n && (
        <p className="fine" role="status">
          Your Window share: {fmtTokens(Number(vest.vested) / 1e6)} of {fmtTokens(Number(vest.share) / 1e6)} {shown} unlocked
          {vest.locked > 0n ? `; the rest unlocks gradually until ${fmtDate(vest.endsAt)}` : ''}.
          {vest.locked > 0n && (stage === 'graduated' ? ' Claim again later for the rest.' : ' Only the unlocked part can be sold.')}
        </p>
      )}
      {vesting !== null && stage === 'window' && (
        <p className="fine">Window tokens on this launch unlock over time: {vestingWords(vesting)}.</p>
      )}
      {activeAddress && (deposit || (stage === 'graduated' && claimMicro > 0n) || (isCreator && creatorFees > 0)) && (
        <div className="claims">
          {deposit && held !== null && deposit.claimable && (
            <p className="fine" role="status">
              Your Window share ({fmtAlgo(micro(deposit.deposited))} ALGO in) is safe in the contract, whole and in your name. Claims open on qwoop.fun on{' '}
              {held.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}, together with token locks with vesting.
            </p>
          )}
          {deposit && !(held !== null && deposit.claimable) && (
            <button className="btn wide" disabled={busy || !deposit.claimable} onClick={() => void claim('claimWindow')} title={deposit.claimable ? '' : 'The Window is still open'}>
              {deposit.claimable ? `Claim your Window share (${fmtAlgo(micro(deposit.deposited))} ALGO in)` : `In the Window: ${fmtAlgo(micro(deposit.deposited))} ALGO`}
            </button>
          )}
          {stage === 'graduated' && claimMicro > 0n && held === null && (
            <button className="btn wide" disabled={busy} onClick={() => void claim('claimTokens')}>
              Move {fmtTokens(Number(claimMicro) / 1e6)} <Label s={ticker} /> to your wallet
            </button>
          )}
          {isCreator && creatorFees > 0 && (
            <button className="btn wide" disabled={busy} onClick={() => void claim('claimCreatorFees')}>
              Claim {fmtAlgo(creatorFees)} ALGO creator fees
            </button>
          )}
        </div>
      )}
      {isCreator && NETWORK === 'mainnet' && (
        // Pera's own forms: the ASA gets its badge in Pera and its explorer, the project its page
        <div className="claims verify">
          <p className="fine">You launched this token. Get it verified on Pera:</p>
          <a className="btn wide" href="https://explorer.perawallet.app/asa-verification/" target="_blank" rel="noopener noreferrer">
            Verify the ASA on Pera
          </a>
          <a className="btn wide" href="https://explorer.perawallet.app/project-verification/" target="_blank" rel="noopener noreferrer">
            Verify your project on Pera
          </a>
        </div>
      )}
    </aside>
  )
}
