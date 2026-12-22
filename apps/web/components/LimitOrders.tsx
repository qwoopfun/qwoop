'use client'

import { cleanLabel } from '@qwoop/market'
import type { Algodv2 } from 'algosdk'
import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type MarketToken, NETWORK } from '@/lib/api'
import { fmtAlgo, fmtCompact, fmtPrice } from '@/lib/format'
import { TINYMAN_FEE_BPS, bpsText, explorer, fromBase, toBase, tokenLabel, wholeTokens } from '@/lib/market'
import {
  type AccountOrderRow,
  DEFAULT_EXPIRY,
  DEFAULT_BOX_MBR,
  EXEC_DEPOSIT,
  EXPIRY_PRESETS,
  MIN_LIMIT_PRICE,
  MIN_ORDER_ALGO,
  OPT_IN_COST,
  ORDER_FEE_BPS,
  PLACE_COST,
  PRICE_MAX_DECIMALS,
  buyMinOut,
  fillQuote,
  fillsAround,
  fmtLeft,
  fmtWhen,
  humanOrders,
  orderPrice,
  ordersApi,
  parsePrice,
  plainPrice,
  poolPrice,
  priceTooLong,
  protectMinOut,
  sellMinOut,
} from '@/lib/orders'
import type { OrdersMarket } from '@/lib/ordersGuard'
import { type LimitDraftApi, type LimitOrderLine } from '@/lib/limitLine'
import { GroupRefused } from '@/lib/refused'
import { maxBuyText, useAlgoBalance } from '@/lib/useAlgoBalance'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useWallet } from '@/lib/wallet'
import { openWallet, useIsFalcon } from './Wallet'

type Tx = ReturnType<typeof useTx>

/** What a finished order transaction says: the refusal in plain words, or the link to it on chain. */
function OrderTxNote({ tx, done }: { tx: Tx; done: string }) {
  if (tx.phase === 'error' && tx.error)
    return (
      <p className="fine dn" role="alert">
        {humanOrders(tx.error)}
      </p>
    )
  if (tx.phase === 'done' && tx.result)
    return (
      <p className="fine up" role="status">
        {tx.result.state === 'confirmed' ? done : 'Sent; waiting for the block.'}{' '}
        <a className="linkish" href={explorer(NETWORK, 'transaction', tx.result.txid)} target="_blank" rel="noopener noreferrer">
          See it on chain
        </a>
      </p>
    )
  return null
}

/**
 * The token's decimals and its Tinyman v2 pool, read from a public node (lib/ordersGuard.ts, loaded
 * with algosdk here, not with the page), never from the API: they set the order's minimum out. LocalNet
 * has no public node, so there (and only there) the API's numbers stand in, as for every other trade,
 * and whether the orders contract holds the token is asked of the wallet's own algod.
 */
async function readMarket(t: MarketToken, algod?: Algodv2 | null): Promise<OrdersMarket> {
  if (NETWORK === 'localnet') {
    if (t.decimals === null) throw new GroupRefused('The token could not be read. Nothing was sent.')
    const pool = t.reserveAlgo !== null && t.reserveAsset !== null ? { reserveAlgo: BigInt(t.reserveAlgo), reserveAsset: BigInt(t.reserveAsset), feeBps: TINYMAN_FEE_BPS } : null
    const appOptedIn = algod ? await (await import('@/lib/ordersGuard')).readAppOptedInVia(algod, BigInt(t.assetId)) : undefined
    return { decimals: t.decimals, pool, ...(appOptedIn !== undefined ? { appOptedIn } : {}) }
  }
  const { readOrdersMarket } = await import('@/lib/ordersGuard')
  return readOrdersMarket(NETWORK, BigInt(t.assetId)).catch(async (e: unknown) => {
    const said = (await import('@/lib/chain')).chainRefusal(e, 'the token')
    throw said instanceof GroupRefused ? said : new GroupRefused('The token could not be read from the chain. Nothing was sent; try again in a moment.')
  })
}

/**
 * A limit order on a Terminal token (Tinyman v2 pool): buy when the price falls to a level, or sell
 * when it rises to one. What it sells stays in the QwoopOrders contract until it fills, the owner
 * cancels or it expires. Below the form, the wallet's open orders on this token.
 *
 * The decimals, the market price and the pool quote all come from the chain (readMarket). An order
 * the pool could fill right now is signed with a minimum out of at least 99% of the pool's quote
 * (lib/orders.ts protectMinOut): a price typed through the market fills at about the market price,
 * never at whatever a bot sandwiching the fill leaves it.
 *
 * The side and the price live in the page's limit draft (lib/limitLine.ts), shared with the chart: the
 * chart draws the price as a line the user can drag, and a drag writes the price field.
 */
export function LimitOrderPanel({ t, buyHeld, onDone, limit }: { t: MarketToken; buyHeld: string | null; onDone: () => void; limit: LimitDraftApi }) {
  const { activeAddress, algodClient } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const { draft, dispatch } = limit
  const { side, price } = draft
  const setPrice = useCallback((text: string) => dispatch({ type: 'type', text }), [dispatch])
  const setSide = (s: 'buy' | 'sell') => dispatch({ type: 'side', side: s })
  const [amount, setAmount] = useState('')
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY)
  const [held, setHeld] = useState<bigint | null>(null)
  const [bump, setBump] = useState(0)
  const { spendable, reload: reloadAlgo } = useAlgoBalance()
  const label = tokenLabel(t)
  // the token as the chain has it, read again every 15 s while the page is visible
  const [chain, setChain] = useState<OrdersMarket | 'failed' | null>(null)
  const tRef = useRef(t)
  const algodRef = useRef(algodClient)
  useEffect(() => {
    tRef.current = t
    algodRef.current = algodClient
  }, [t, algodClient])
  useEffect(() => {
    let live = true
    setChain(null)
    const load = () => {
      if (document.visibilityState !== 'visible') return
      readMarket(tRef.current, algodRef.current).then(
        (m) => live && setChain(m),
        () => live && setChain((c) => (c === null ? 'failed' : c)),
      )
    }
    load()
    const id = setInterval(load, 15_000)
    return () => {
      live = false
      clearInterval(id)
    }
  }, [t.assetId])
  const onChain = chain !== null && chain !== 'failed' ? chain : null
  const decimals = onChain?.decimals ?? null
  const pool = onChain?.pool ?? null
  // the first order on a token pays the orders contract's opt-in to it (qwoop-orders/2): known only once read
  const firstOnToken = onChain?.appOptedIn === false
  // the pool's own price, from its reserves on chain (not the API's last price)
  const market = pool !== null && decimals !== null ? poolPrice(pool, decimals) : null
  const tooSmall = market !== null && market < MIN_LIMIT_PRICE
  // the chart turns the side when the line is dragged across this price
  useEffect(() => {
    dispatch({ type: 'market', market })
  }, [dispatch, market])
  // the amount is ALGO on a buy and tokens on a sell: a side turned on the chart starts it again
  const lastSide = useRef(side)
  useEffect(() => {
    if (lastSide.current !== side) setAmount('')
    lastSide.current = side
  }, [side])

  const loadBalance = useCallback(async () => {
    if (!activeAddress || !algodClient) return setHeld(null)
    try {
      const r = await algodClient.accountAssetInformation(activeAddress, BigInt(t.assetId)).do()
      setHeld(r.assetHolding?.amount ?? 0n)
    } catch {
      setHeld(0n)
    }
  }, [activeAddress, algodClient, t.assetId])
  useEffect(() => {
    void loadBalance()
  }, [loadBalance])

  // the price field starts at the market price, the place most orders are set from
  useEffect(() => {
    if (price === '' && market !== null && market > 0) setPrice(plainPrice(market))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market])

  // the wallet's open orders on this token go on the chart too (thin lines); none without a wallet
  const onRows = useCallback(
    (rows: readonly AccountOrderRow[]) =>
      dispatch({ type: 'orders', orders: rows.flatMap((o): LimitOrderLine[] => (o.decimals === null ? [] : [{ id: o.orderId, side: o.side, price: orderPrice(o, o.decimals) }])) }),
    [dispatch],
  )
  useEffect(() => {
    if (!activeAddress) dispatch({ type: 'orders', orders: [] })
  }, [activeAddress, dispatch])

  const { reset, phase } = tx
  useEffect(() => {
    if (phase === 'error' || phase === 'done') reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, price, side, expiry])

  const p = parsePrice(price)
  const longPrice = priceTooLong(price)
  const inBase = decimals === null ? 0n : side === 'buy' ? toBase(amount, 6) : toBase(amount, decimals)
  // the minimum the typed price asks for, then raised to 99% of the pool's quote when the pool already pays more
  const userMinOut = useMemo(() => (p === null || inBase === 0n || decimals === null ? 0n : side === 'buy' ? buyMinOut(inBase, p, decimals) : sellMinOut(inBase, p, decimals)), [p, inBase, decimals, side])
  const quote = pool !== null && inBase > 0n ? fillQuote(side, inBase, pool) : 0n
  const { minOut, clamped } = userMinOut === 0n ? { minOut: 0n, clamped: false } : protectMinOut(userMinOut, quote)
  const priceNum = p === null ? null : Number(p.num) / Number(p.den)
  const trigger = priceNum === null ? null : fillsAround(side, priceNum, pool?.feeBps)
  const now = Math.floor(Date.now() / 1000)
  const until = now + EXPIRY_PRESETS[expiry]!.seconds
  const sellsOff = t.flags.freeze || t.flags.clawback
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'

  // the first reason the order cannot go, said on the button
  const problem =
    chain === 'failed' ? 'Could not read the token from the chain'
    : decimals === null ? 'Reading the token…'
    : pool === null ? 'No Tinyman v2 pool for this token'
    : tooSmall ? 'Price too small for limit orders'
    : side === 'buy' && buyHeld !== null ? buyHeld
    : side === 'sell' && sellsOff ? 'Limit sells are off for this token'
    : inBase === 0n ? `Enter an amount`
    : longPrice ? `At most ${PRICE_MAX_DECIMALS} decimals in the price`
    : p === null ? 'Enter a price'
    : side === 'buy' && inBase < MIN_ORDER_ALGO ? 'At least 1 ALGO'
    : side === 'sell' && held !== null && inBase > held ? 'More than you hold'
    : side === 'sell' && minOut < MIN_ORDER_ALGO ? 'The order must bring at least 1 ALGO'
    : minOut === 0n ? 'Enter a price'
    : null
  // the pool already pays the typed price (its quote, read on chain, meets the minimum): the order fills within seconds
  const immediate = quote > 0n && userMinOut > 0n && userMinOut <= quote
  const far = priceNum !== null && market !== null && market > 0 && (priceNum / market > 2 || priceNum / market < 0.25)

  const submit = async () => {
    if (!activeAddress) return openWallet()
    if (problem !== null || busy || decimals === null) return
    const typed = { side, inBase, userMinOut, decimals }
    // the pool is read once more right before the order is built: the 99% floor is set against the pool as it is now
    const r = await tx.run(
      'placeOrder',
      async () => {
        const m = await readMarket(t, algodClient)
        if (m.decimals !== typed.decimals) throw new GroupRefused("The token's decimals on chain are not the ones shown. Nothing was sent; check the order again.")
        if (m.pool === null) throw new GroupRefused('This token has no Tinyman v2 pool for an order to fill on. Nothing was sent.')
        const final = protectMinOut(typed.userMinOut, fillQuote(typed.side, typed.inBase, m.pool)).minOut
        return { assetId: t.assetId, side: typed.side, amountIn: typed.inBase.toString(), minOut: final.toString(), expiresAt: String(until), decimals: m.decimals, falcon }
      },
      t.assetId,
    )
    if (r) {
      setAmount('')
      void loadBalance()
      reloadAlgo()
      setBump((n) => n + 1)
      onDone()
    }
  }

  return (
    <section className="panel buy limit" aria-label={`Limit order on ${label}`}>
      <p className="buy-lead">
        {side === 'buy' ? `Buy ${label} when its price falls to yours.` : `Sell ${label} when its price rises to yours.`} The order waits in the Qwoop orders contract, on its Tinyman v2 pool, and our bot fills it once the pool pays your price. You can cancel it any time.
      </p>
      <div className="swap-head">
        <div className="swap-tabs" role="group" aria-label="Buy or sell">
          <button type="button" aria-pressed={side === 'buy'} className={side === 'buy' ? 'on buy' : ''} onClick={() => side !== 'buy' && (setSide('buy'), setAmount(''))}>
            Limit buy
          </button>
          <button type="button" aria-pressed={side === 'sell'} className={side === 'sell' ? 'on sell' : ''} onClick={() => side !== 'sell' && (setSide('sell'), setAmount(''))}>
            Limit sell
          </button>
        </div>
      </div>
      <div className="pay">
        <span className="pay-top">
          <label htmlFor={`lo-amt-${t.assetId}`} className="fine">
            {side === 'buy' ? 'Spend' : 'Sell'}
          </label>
          {side === 'sell' && held !== null && decimals !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(fromBase(held, decimals))}>
              You have {fmtCompact(wholeTokens(held, decimals))}
            </button>
          ) : side === 'buy' && activeAddress && spendable !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(maxBuyText(spendable))} title="Fills your balance minus 0.2 ALGO kept for fees and deposits">
              You have {fmtAlgo(Number(spendable) / 1e6)} ALGO
            </button>
          ) : (
            <span className="fine" aria-hidden="true">
              Enter amount
            </span>
          )}
        </span>
        <span className="pay-row">
          <input id={`lo-amt-${t.assetId}`} inputMode="decimal" placeholder="0" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))} aria-label={`Amount in ${side === 'buy' ? 'ALGO' : label}`} />
          <b>{side === 'buy' ? 'ALGO' : label}</b>
        </span>
      </div>
      <div className="pay">
        <span className="pay-top">
          <label htmlFor={`lo-px-${t.assetId}`} className="fine">
            {side === 'buy' ? 'At most, per token' : 'At least, per token'}
          </label>
          {market !== null && (
            <button type="button" className="linkish" onClick={() => setPrice(plainPrice(market))} title="Set the price to the pool's price on chain">
              Market {fmtPrice(market)}
            </button>
          )}
        </span>
        <span className="pay-row">
          <input id={`lo-px-${t.assetId}`} inputMode="decimal" placeholder="0" autoComplete="off" value={price} onChange={(e) => setPrice(e.target.value)} aria-label="Price in ALGO per token" />
          <b>ALGO</b>
        </span>
      </div>
      {market !== null && (
        <div className="preset-row" role="group" aria-label="Price presets">
          {(side === 'buy' ? [-5, -10, -25, -50] : [5, 10, 25, 100]).map((pct) => (
            <button key={pct} type="button" onClick={() => dispatch({ type: 'preset', market, pct })}>
              {pct > 0 ? `+${pct}%` : `${pct}%`}
            </button>
          ))}
        </div>
      )}
      <div className="preset-row three" role="group" aria-label="The order expires after">
        {EXPIRY_PRESETS.map((e, i) => (
          <button key={e.label} type="button" aria-pressed={expiry === i} className={expiry === i ? 'on' : ''} onClick={() => setExpiry(i)}>
            {e.label}
          </button>
        ))}
      </div>
      <div className="receive">
        <span className="fine">You get at least</span>
        <b className="tnum">{minOut === 0n || decimals === null ? '0' : side === 'buy' ? `${fmtCompact(wholeTokens(minOut, decimals))} ${label}` : `${fmtAlgo(Number(minOut) / 1e6)} ALGO`}</b>
      </div>
      <dl className="quote">
        <dt title={`The Tinyman pool's own price must reach about this, its ${pool ? bpsText(pool.feeBps) : 'own'} fee and Qwoop's 1% included; your order's own price impact comes on top`}>Fills when the pool price is</dt>
        <dd className="tnum">{trigger === null ? 'n/a' : `about ${fmtPrice(trigger)} or ${side === 'buy' ? 'lower' : 'higher'}`}</dd>
        <dt>Qwoop fee ({Number(ORDER_FEE_BPS) / 100}%)</dt>
        <dd>on the fill only; cancelling is free</dd>
        <dt title={`${fmtAlgo(Number(DEFAULT_BOX_MBR) / 1e6)} ALGO for the order's storage comes back when it closes; ${fmtAlgo(Number(EXEC_DEPOSIT) / 1e6)} ALGO pays whoever fills or expires it, and comes back if you cancel`}>Deposit</dt>
        <dd>{fmtAlgo(Number(PLACE_COST) / 1e6)} ALGO, mostly back</dd>
        {firstOnToken && (
          <>
            <dt title="The orders contract must hold a token before it can take orders on it. Algorand keeps 0.1 ALGO in the contract for that holding, permanently: it does not come back when the order closes">First order on this token</dt>
            <dd>+{fmtAlgo(Number(OPT_IN_COST) / 1e6)} ALGO, once, not refunded</dd>
          </>
        )}
        <dt>Expires</dt>
        <dd>{fmtWhen(until)}</dd>
      </dl>
      {immediate && clamped && (
        <p className="fine warn-note" role="status">
          Your price is past the market price: the order fills now at about the market price, protected to within 1%. You get at least {side === 'buy' ? `${fmtCompact(wholeTokens(minOut, decimals ?? 0))} ${label}` : `${fmtAlgo(Number(minOut) / 1e6)} ALGO`}, not the lower minimum your price alone would allow.
        </p>
      )}
      {immediate && !clamped && <p className="fine">At this price the pool already pays you: the order fills within seconds, at your price or better.</p>}
      {far && !immediate && <p className="fine">This price is far from the pool&apos;s price on chain. The order may never fill before it expires.</p>}
      {tooSmall && <p className="fine dn">This token&apos;s price is under 0.000000000001 ALGO per token, too small to type exactly. Limit orders are off for it; a Market trade still works.</p>}
      {firstOnToken && (
        <p className="fine">
          No limit order has been placed on {label} yet. Yours also pays {fmtAlgo(Number(OPT_IN_COST) / 1e6)} ALGO, once, for the Qwoop orders contract to hold {label}. That 0.1 ALGO stays in the contract permanently (Algorand keeps it for the holding), and it opens {label} to limit orders for everyone after you.
        </p>
      )}
      {side === 'buy' && held === 0n && <p className="fine">Your first order on {label} also opts your wallet in to it: Algorand keeps 0.1 ALGO of yours as the deposit for holding a token.</p>}
      {side === 'buy' && (t.flags.freeze || t.flags.clawback) && <p className="fine dn">This token has a {t.flags.clawback ? 'clawback' : 'freeze'} address. Your ALGO is safe in the contract (cancel always pays it back), but the tokens you buy can be {t.flags.clawback ? 'taken back' : 'frozen'} by that address.</p>}
      {side === 'sell' && sellsOff && <p className="fine dn">Limit sells are off for this token: its {t.flags.clawback ? 'clawback' : 'freeze'} address could reach the tokens in the contract. Limit buys still work.</p>}
      <button type="button" className="btn btn-brand wide" disabled={busy || (!!activeAddress && problem !== null)} onClick={() => void submit()}>
        {busy ? PHASE_LABEL[tx.phase] : !activeAddress ? 'Connect wallet' : (problem ?? (side === 'buy' ? `Place limit buy` : `Place limit sell`))}
      </button>
      <OrderTxNote tx={tx} done="Order placed." />
      <p className="fine">
        Fills are best effort: our bot fills the order once the pool pays your price, and anyone else may too. A price that only touches yours for a moment may not fill it. A buy that waits for a price far below can fill after a crash: pick the expiry with that in mind.{' '}
        <Link href="/risks#orders">Risks</Link>
      </p>
      {activeAddress && <OwnOrders address={activeAddress} asset={t.assetId} bump={bump} onChange={() => (void loadBalance(), reloadAlgo())} onRows={onRows} />}
    </section>
  )
}

/**
 * A wallet's open limit orders (one token's, or all of them), each with Cancel. Read from the
 * contract's boxes through the API: a filled, cancelled or expired order leaves the list.
 */
export function OwnOrders({ address, asset, bump = 0, onChange, onRows, title }: { address: string; asset?: string; bump?: number; onChange?: () => void; onRows?: (rows: readonly AccountOrderRow[]) => void; title?: string }) {
  const tx = useTx()
  const [rows, setRows] = useState<AccountOrderRow[] | null>(null)
  // the rows also go up to the page (the chart's order lines), through a ref so the poll does not restart
  const onRowsRef = useRef(onRows)
  onRowsRef.current = onRows
  useEffect(() => {
    if (rows !== null) onRowsRef.current?.(rows)
  }, [rows])
  const [tick, setTick] = useState(0)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const [cancelling, setCancelling] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const load = () => {
      if (document.visibilityState !== 'visible') return
      ordersApi.account(address, asset).then(
        (d) => alive && setRows(d.enabled ? (d.orders ?? []) : []),
        () => undefined,
      )
      setNow(Math.floor(Date.now() / 1000))
    }
    load()
    const id = setInterval(load, 15_000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [address, asset, bump, tick])

  const refresh = useCallback(() => {
    setTick((n) => n + 1)
    setTimeout(() => setTick((n) => n + 1), 4_000)
  }, [])
  // a new order lands a block after the form's answer: read once more a moment later
  useEffect(() => {
    if (bump === 0) return
    const id = setTimeout(() => setTick((n) => n + 1), 4_000)
    return () => clearTimeout(id)
  }, [bump])

  const cancel = async (o: AccountOrderRow) => {
    setCancelling(o.orderId)
    const r = await tx.run('cancelOrder', { orderId: o.orderId, assetId: o.assetId }, o.assetId)
    setCancelling(null)
    if (r) {
      refresh()
      onChange?.()
    }
  }

  if (rows === null || (rows.length === 0 && tx.phase !== 'done')) return null
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  return (
    <div className={asset === undefined ? 'orders-own locks-account' : 'orders-own'}>
      <h3 className="locks-title">{title ?? 'Your open orders'}</h3>
      <ul className="locks-list">
        {rows.map((o) => {
          const d = o.decimals ?? 0
          const unit = cleanLabel(o.ticker ?? '') || `ASA ${o.assetId}`
          const algo = Number(o.side === 'buy' ? o.amountIn : o.minOut) / 1e6
          const toks = wholeTokens(BigInt(o.side === 'buy' ? o.minOut : o.amountIn), d)
          return (
            <li key={o.orderId} className="locks-row">
              <div className="locks-line">
                <span>
                  <span className={`tag ${o.side === 'buy' ? 'up' : 'dn'}`}>{o.side === 'buy' ? 'Buy' : 'Sell'}</span>{' '}
                  {asset === undefined && (
                    <Link href={o.qwoop ? `/t/${o.assetId}` : `/m/${o.assetId}`}>{o.name ? cleanLabel(o.name) : unit}</Link>
                  )}{' '}
                  <b className="tnum">
                    {o.side === 'buy' ? `${fmtAlgo(algo)} ALGO for at least ${fmtCompact(toks)} ${unit}` : `${fmtCompact(toks)} ${unit} for at least ${fmtAlgo(algo)} ALGO`}
                  </b>
                </span>
                <button type="button" className="btn" disabled={busy} onClick={() => void cancel(o)}>
                  {busy && cancelling === o.orderId ? PHASE_LABEL[tx.phase] : 'Cancel'}
                </button>
              </div>
              <p className="fine">
                {o.decimals !== null ? `${fmtPrice(orderPrice(o, d))} ALGO per token` : 'price n/a'} · {fmtLeft(o.expiresAt, now)} · order #{o.orderId}
              </p>
            </li>
          )
        })}
      </ul>
      <OrderTxNote tx={tx} done="Order cancelled: everything it held is back in your wallet." />
    </div>
  )
}

/** /me: every open limit order of the connected wallet, across tokens. Nothing shows when there is none. */
export function AccountOrders({ address }: { address: string }) {
  return <OwnOrders address={address} title="Open limit orders" />
}
