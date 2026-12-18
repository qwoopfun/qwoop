'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { CoinRow } from '@/lib/coins'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useWallet } from '@/lib/wallet'
import type { QuickBuyApi } from './CoinsView'
import { openWallet, useIsFalcon } from './Wallet'

/** Quick buys go out with a 2% floor on the tokens received. */
export const QUICK_SLIPPAGE_BPS = 200

/**
 * The quick buy of the coins table and of the home's spotlight: one transaction at a time through the
 * usual trade path (the API builds and simulates the group with the Terminal fee, the browser checks it
 * before the wallet sees it, 2% slippage floor), a Window deposit while the token's Window is open.
 * The result shows as a toast. Without a wallet, a tap opens the wallet menu and nothing is built.
 */
export function useQuickBuyTx(): { buy: QuickBuyApi; toast: React.ReactNode } {
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const [target, setTarget] = useState<{ asset: string; ticker: string; amount: string; deposit: boolean } | null>(null)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const { phase, reset } = tx

  const onBuy = (row: CoinRow, amountMicro: bigint, amountText: string) => {
    if (!activeAddress) return openWallet()
    if (busy || row.launch === null) return
    const deposit = row.status === 'window'
    setTarget({ asset: row.t.asset, ticker: row.t.ticker, amount: amountText, deposit })
    const launch = { launchId: row.launch.launchId, factoryAppId: row.launch.factoryAppId }
    const body = deposit ? { ...launch, falcon, amount: amountMicro.toString() } : { ...launch, falcon, algoIn: amountMicro.toString(), slippageBps: QUICK_SLIPPAGE_BPS }
    void tx.run(deposit ? 'deposit' : 'buy', body, row.t.asset)
  }

  // a confirmed buy says so for a few seconds, then the toast goes
  useEffect(() => {
    if (phase !== 'done') return
    const t = setTimeout(reset, 8_000)
    return () => clearTimeout(t)
  }, [phase, reset])

  const toast =
    target && phase !== 'idle' ? (
      <div className={`qb-toast ${phase === 'error' ? 'is-err' : phase === 'done' ? 'is-ok' : ''}`} role="status" aria-live="polite">
        <p>
          {phase === 'error' ? (
            <>
              <b>Quick buy of {target.ticker} failed.</b> {tx.error}
            </>
          ) : phase === 'done' ? (
            <>
              <b>{target.deposit ? `Deposited ${target.amount} ALGO in the ${target.ticker} Window.` : `Bought ${target.ticker} with ${target.amount} ALGO.`}</b>{' '}
              <Link href={`/t/${target.asset}`} className="linkish">
                Open {target.ticker}
              </Link>
            </>
          ) : (
            <>
              <b>
                {target.deposit ? 'Deposit' : 'Quick buy'}: {target.amount} ALGO of {target.ticker}.
              </b>{' '}
              {PHASE_LABEL[phase]}
            </>
          )}
        </p>
        {!busy && (
          <button type="button" className="qb-x" onClick={reset} aria-label="Dismiss">
            ×
          </button>
        )}
      </div>
    ) : null

  return { buy: { busy, onBuy }, toast }
}
