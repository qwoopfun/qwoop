'use client'

import { useWallet } from '@txnlab/use-wallet-react'
import { useCallback, useRef, useState } from 'react'
import { ApiError, NETWORK, type TxQuote, type TxResult, api } from './api'
import { GroupRefused, checkGroup } from './guard'

export type TxPhase = 'idle' | 'building' | 'signing' | 'sending' | 'done' | 'error'

export interface TxState {
  phase: TxPhase
  quote: TxQuote | null
  result: TxResult | null
  error: string | null
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))

/**
 * One trade or claim: the API builds the group (and the sponsor pays its fee when it can), the
 * wallet signs only the user's transactions, the API checks them byte for byte and sends.
 */
export function useTx() {
  const { activeAddress, signTransactions } = useWallet()
  const [state, setState] = useState<TxState>({ phase: 'idle', quote: null, result: null, error: null })
  // one transaction at a time: a double click or a second Enter must not send twice
  const inFlight = useRef(false)

  const run = useCallback(
    /** `asset`: the token being traded; the browser refuses a Tinyman trade of any other (lib/guard.ts). */
    async (method: string, body: Record<string, unknown> | (() => Promise<Record<string, unknown>>), asset?: string | bigint): Promise<TxResult | null> => {
      if (inFlight.current) return null
      if (!activeAddress) {
        setState({ phase: 'error', quote: null, result: null, error: 'Connect a wallet first.' })
        return null
      }
      inFlight.current = true
      setState({ phase: 'building', quote: null, result: null, error: null })
      let sent = false
      try {
        if (typeof body === 'function') body = await body()
        const quote = await api.build(method, { sender: activeAddress, ...body })
        setState({ phase: 'signing', quote, result: null, error: null })
        const group = quote.txns.map(b64)
        // the browser checks what the API built before the wallet sees it (lib/guard.ts)
        checkGroup(group, quote.signIndexes, activeAddress, undefined, NETWORK === 'mainnet', asset === undefined ? undefined : BigInt(asset))
        const signed = await signTransactions(group, quote.signIndexes)
        const mine = quote.signIndexes.map((i) => signed[i])
        if (mine.some((s) => s == null)) throw new Error('The wallet did not sign every transaction.')
        setState({ phase: 'sending', quote, result: null, error: null })
        sent = true
        const result = await api.submit(quote.quoteId, mine.map((s) => toB64(s!)))
        setState({ phase: 'done', quote, result, error: null })
        return result
      } catch (e) {
        setState((s) => ({ ...s, phase: 'error', error: explainError(e, sent) }))
        return null
      } finally {
        inFlight.current = false
      }
    },
    [activeAddress, signTransactions],
  )

  const reset = useCallback(() => setState({ phase: 'idle', quote: null, result: null, error: null }), [])
  return { ...state, run, reset, address: activeAddress }
}

/** What went wrong, in words a trader can act on. */
function explainError(e: unknown, sent: boolean): string {
  const raw = (e as Error)?.message ?? ''
  if (e instanceof GroupRefused) return raw
  if (e instanceof ApiError) {
    if (sent && (e.status >= 500 || e.status === 0)) return 'We could not confirm it. It may still land: check your wallet before trying again.'
    return humanContract(e.message)
  }
  if (/4001|reject|cancel|closed/i.test(raw)) return 'You cancelled in the wallet. Nothing was sent.'
  if (/failed to fetch|network|load failed/i.test(raw)) {
    return sent ? 'The connection dropped after signing. It may still land: check your wallet before trying again.' : 'No connection to Qwoop right now. Nothing was sent; try again in a moment.'
  }
  return sent ? `${raw || 'Something went wrong'}. Check your wallet before trying again.` : `${raw || 'Something went wrong'}. Nothing was sent.`
}

/** The contract's own messages, said plainly. */
function humanContract(m: string): string {
  const words: [RegExp, string][] = [
    [/^slippage$|minOut|slippage/i, 'The price moved more than your slippage limit. Nothing was sent; check the new quote and try again.'],
    [/insufficient balance|sell exceeds circulating/i, 'That is more than you hold here.'],
    [/overspend|below minimum balance/i, 'Not enough ALGO in your wallet for this, the deposits the chain asks for included.'],
    [/window closed/i, 'The Window has closed. The token now trades on its curve.'],
    [/window open/i, 'The Window is still open: deposit now, trading starts when it closes.'],
    [/window wallet cap/i, 'That is above the Window cap per wallet.'],
    [/deposit below minimum|amount too small/i, 'The amount is too small.'],
    [/curve complete/i, 'The curve just filled. Trading moves to Tinyman in a few blocks.'],
    [/nothing to claim|no deposit|no balance/i, 'There is nothing to claim here (yet).'],
    [/not graduated/i, 'That opens after the token graduates.'],
    [/only the creator/i, 'Only the creator can do that.'],
    [/not in the live root/i, 'The weekly rebate list just changed. Reload the page and claim again.'],
    [/first claim must cover/i, 'Not enough yet to cover the storage deposit of a first claim.'],
  ]
  return words.find(([r]) => r.test(m))?.[1] ?? m
}

/** Words for each step, shown on the button. */
export const PHASE_LABEL: Record<TxPhase, string> = {
  idle: '',
  building: 'Checking on chain…',
  signing: 'Confirm in your wallet…',
  sending: 'Sending…',
  done: 'Done',
  error: '',
}
