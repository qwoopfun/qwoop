'use client'

import type { TxPhase } from './useTx'

/**
 * One transaction's life, told to the page-wide toast (components/TxToast.tsx): every useTx() run sends
 * its steps here, so the toast follows a trade from the wallet to the block wherever it was started.
 */
export interface TxEvent {
  /** One run of one useTx(): the toast shows the newest run and ignores late steps of older ones. */
  readonly id: number
  readonly method: string
  readonly phase: TxPhase
  readonly txid?: string | undefined
  readonly round?: string | undefined
  readonly confirmed?: boolean | undefined
  /** The network fee was paid by Qwoop's sponsor, not the user. */
  readonly sponsored?: boolean | undefined
  readonly error?: string | null | undefined
  /** The Qwoop (Terminal) fee in this group, microALGO, shown while the wallet asks; with the holder discount flag. */
  readonly feeMicro?: string | null | undefined
  readonly feeDiscount?: boolean | undefined
  /** What the caller says about this run (useTx's run(..., meta)). */
  readonly meta?: TxMeta | undefined
}

/** A caller's words for its run: a title ("Quick buy: 5 ALGO of CAT") and a link to the token once done. */
export interface TxMeta {
  readonly title?: string
  readonly href?: string
  readonly hrefLabel?: string
}

const NAME = 'qwoop:tx'
let last = 0

/** A fresh id for a new run. */
export const nextTxId = (): number => ++last

export function emitTx(e: TxEvent): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<TxEvent>(NAME, { detail: e }))
}

export function onTx(fn: (e: TxEvent) => void): () => void {
  const h = (ev: Event) => fn((ev as CustomEvent<TxEvent>).detail)
  window.addEventListener(NAME, h)
  return () => window.removeEventListener(NAME, h)
}

/** What the user is doing, in two or three words. */
export function txLabel(method: string): string {
  const words: Record<string, string> = {
    buy: 'Buy',
    marketBuy: 'Buy',
    sell: 'Sell',
    marketSell: 'Sell',
    deposit: 'Window deposit',
    claimWindow: 'Window claim',
    claimTokens: 'Move to wallet',
    claimCreatorFees: 'Creator fees',
    claimRewards: 'Rebate claim',
    launch: 'Launch',
    placeOrder: 'Limit order',
    cancelOrder: 'Cancel order',
    lock: 'Lock',
    extendLock: 'Extend lock',
    withdrawLock: 'Unlock',
  }
  return words[method] ?? 'Transaction'
}
