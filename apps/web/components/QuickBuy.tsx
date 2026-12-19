'use client'

import type { CoinRow } from '@/lib/coins'
import { useTx } from '@/lib/useTx'
import { useWallet } from '@/lib/wallet'
import type { QuickBuyApi } from './CoinsView'
import { openWallet, useIsFalcon } from './Wallet'

/** Quick buys go out with a 2% floor on the tokens received. */
export const QUICK_SLIPPAGE_BPS = 200

/**
 * The quick buy of the coins table and of the home's spotlight: one transaction at a time through the
 * usual trade path (the API builds and simulates the group with the Terminal fee, the browser checks it
 * before the wallet sees it, 2% slippage floor), a Window deposit while the token's Window is open.
 * The page-wide toast (TxToast) follows it. Without a wallet, a tap opens the wallet menu and nothing is built.
 */
export function useQuickBuyTx(): { buy: QuickBuyApi; toast: React.ReactNode } {
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'

  const onBuy = (row: CoinRow, amountMicro: bigint, amountText: string) => {
    if (!activeAddress) return openWallet()
    if (busy || row.launch === null) return
    const deposit = row.status === 'window'
    const launch = { launchId: row.launch.launchId, factoryAppId: row.launch.factoryAppId }
    const body = deposit ? { ...launch, falcon, amount: amountMicro.toString() } : { ...launch, falcon, algoIn: amountMicro.toString(), slippageBps: QUICK_SLIPPAGE_BPS }
    const title = deposit ? `Deposit: ${amountText} ALGO in the ${row.t.ticker} Window` : `Quick buy: ${amountText} ALGO of ${row.t.ticker}`
    void tx.run(deposit ? 'deposit' : 'buy', body, row.t.asset, { title, href: `/t/${row.t.asset}`, hrefLabel: `Open ${row.t.ticker}` })
  }

  return { buy: { busy, onBuy }, toast: null }
}
