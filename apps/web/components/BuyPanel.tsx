'use client'

import * as C from '@qwoop/curve'
import Link from 'next/link'
import { useMemo, useState } from 'react'
import { fmtAlgo, fmtTokens } from '@/lib/format'
import { decimalToMicro, useSwapSettings } from '@/lib/useSwapSettings'
import { PresetRow, TradeHead } from './SwapSettings'

// the Window cap per wallet, written out in full (329.828901): a rounded figure would be just above it and refused
const CAP_TEXT = (Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / 1e6).toString()

interface Props {
  readonly ticker: string
  readonly stage: 'window' | 'curve' | 'graduated'
  readonly realAlgo: string
  readonly tokenReserve: string
}

/** Buy / sell quote on the real curve math. Signing comes with Pera Connect on testnet. */
export function BuyPanel({ ticker, stage, realAlgo, tokenReserve }: Props) {
  const { settings, save, slippageBps } = useSwapSettings()
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('50')
  const state: C.CurveState = useMemo(() => ({ realAlgo: BigInt(realAlgo), tokenReserve: BigInt(tokenReserve) }), [realAlgo, tokenReserve])

  const quote = useMemo(() => {
    const m = decimalToMicro(amount)
    if (m === 0n) return null
    try {
      if (stage === 'window') {
        const cap = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
        return { kind: 'deposit' as const, over: m > cap }
      }
      if (side === 'buy') {
        const q = C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, state, m)
        return { kind: 'buy' as const, out: Number(q.tokensOut) / 1e6, fee: Number(q.fee.creator + q.fee.platform + q.fee.liquidity) / 1e6, refund: Number(q.refund) / 1e6 }
      }
      const q = C.quoteSell(C.DEFAULT_PARAMS, C.DEFAULT_FEES, state, m)
      return { kind: 'sell' as const, out: Number(q.algoOut) / 1e6, fee: Number(q.fee.creator + q.fee.platform + q.fee.liquidity) / 1e6 }
    } catch {
      return null
    }
  }, [amount, side, stage, state])

  if (stage === 'graduated') {
    return (
      <aside className="panel buy">
        <p className="buy-lead">This curve is complete. Trading moved to its Tinyman v2 pool, where the liquidity is locked forever.</p>
      </aside>
    )
  }

  const unit = stage === 'window' || side === 'buy' ? 'ALGO' : ticker
  const outUnit = stage === 'window' ? ticker : side === 'buy' ? ticker : 'ALGO'
  const selling = side === 'sell' && stage !== 'window'
  const amountMicro = decimalToMicro(amount)
  const activeBuy = settings.buy.findIndex((v) => amountMicro > 0n && decimalToMicro(String(v)) === amountMicro)
  const switchSide = (s: 'buy' | 'sell') => {
    if (s !== side) setAmount('')
    setSide(s)
  }
  return (
    <aside className="panel buy">
      <p className="buy-lead">
        {stage === 'window'
          ? 'The Window is open. Deposit now and you pay the same price as every other depositor who joins before it closes.'
          : 'On the bonding curve. When it fills, trading moves to Tinyman v2 with the liquidity locked.'}
      </p>
      <TradeHead side={side} onSide={stage !== 'window' ? switchSide : null} title="Window deposit" settings={settings} onSave={save} />
      <div className="pay">
        <span className="pay-top">
          <label htmlFor="amt-demo" className="fine">
            {stage === 'window' ? 'Deposit' : side === 'buy' ? 'Pay' : 'Sell'}
          </label>
          {stage === 'window' ? (
            <button type="button" className="linkish" onClick={() => setAmount(CAP_TEXT)}>
              Max
            </button>
          ) : (
            <span className="fine" aria-hidden="true">
              Enter amount
            </span>
          )}
        </span>
        <span className="pay-row">
          <input id="amt-demo" inputMode="decimal" placeholder="0" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} aria-label={`Amount in ${unit}`} />
          <b>{unit}</b>
        </span>
      </div>
      {selling ? (
        <>
          {/* the demo has no wallet, so there is no balance to take a share of */}
          <PresetRow values={settings.sell} kind="pct" active={null} disabled onPick={() => {}} />
          <p className="fine preset-note">Connect a wallet to sell a share of your balance.</p>
        </>
      ) : (
        <PresetRow values={settings.buy} kind="algo" active={activeBuy < 0 ? null : activeBuy} onPick={(v) => setAmount(String(v))} />
      )}
      <div className="receive">
        <span className="fine">You receive</span>
        <b className="tnum">
          {quote?.kind === 'buy' && `${fmtTokens(quote.out)} ${outUnit}`}
          {quote?.kind === 'sell' && `${fmtAlgo(quote.out)} ${outUnit}`}
          {quote?.kind === 'deposit' && `your share of ${outUnit}`}
          {quote === null && '0'}
        </b>
      </div>
      <dl className="quote">
        {quote?.kind === 'deposit' && (
          <>
            <dt>Price</dt>
            <dd>same for every depositor</dd>
            <dt>Wallet cap</dt>
            <dd className={quote.over ? 'dn' : ''}>{CAP_TEXT} ALGO</dd>
          </>
        )}
        {(quote?.kind === 'buy' || quote?.kind === 'sell') && (
          <>
            <dt>Fee (1%)</dt>
            <dd>{fmtAlgo(quote.fee)} ALGO</dd>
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
      </dl>
      <button className="btn btn-brand wide" disabled>
        {stage === 'window' ? 'Deposit' : side === 'buy' ? `Buy ${ticker}` : `Sell ${ticker}`}
      </button>
      <p className="fine center">Demo: trading opens when the app runs on chain. One tap in the wallet signs the whole trade.</p>
      <p className="fine panel-risks">
        <Link href="/risks">Risks</Link> · tokens can go to zero.
      </p>
    </aside>
  )
}
