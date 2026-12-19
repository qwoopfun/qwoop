'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import * as C from '@qwoop/curve'
import { ApiError, type TxQuote, type TxResult, api, humanError } from './api'
import { storedRef } from './referral'
import { GroupRefused } from './refused'
import { type TxMeta, emitTx, nextTxId } from './txEvents'
import { ensureWallet, useWallet } from './wallet'

/** The methods that can carry the Terminal fee, and so referral shares (a graduated token's buy and sell too). */
const REF_METHODS: ReadonlySet<string> = new Set(['marketBuy', 'marketSell', 'buy', 'sell'])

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
  const { activeAddress, ready } = useWallet()
  const [state, setState] = useState<TxState>({ phase: 'idle', quote: null, result: null, error: null })
  // one transaction at a time: a double click or a second Enter must not send twice
  const inFlight = useRef(false)
  // a connected wallet: the guard loads ahead of the first trade (algosdk came with the wallet stack)
  useEffect(() => {
    if (ready && activeAddress) void import('./txGuard').catch(() => undefined)
  }, [ready, activeAddress])

  const run = useCallback(
    /** `asset`: the token being traded; the browser refuses a Tinyman trade of any other (lib/guard.ts). `meta`: the toast's words for this run. */
    async (method: string, body: Record<string, unknown> | (() => Promise<Record<string, unknown>>), asset?: string | bigint, meta?: TxMeta): Promise<TxResult | null> => {
      if (inFlight.current) return null
      if (!activeAddress) {
        setState({ phase: 'error', quote: null, result: null, error: 'Connect a wallet first.' })
        return null
      }
      inFlight.current = true
      // every step also goes to the page-wide toast (components/TxToast.tsx)
      const id = nextTxId()
      let cur: TxState = { phase: 'building', quote: null, result: null, error: null }
      const step = (next: TxState) => {
        cur = next
        setState(next)
        emitTx({ id, method, meta, phase: next.phase, txid: next.result?.txid, round: next.result?.round, confirmed: next.result?.state === 'confirmed', sponsored: next.result?.sponsored ?? next.quote?.sponsored, feeMicro: next.quote?.terminalFeeMicro ?? null, feeDiscount: next.quote?.feeDiscount, error: next.error })
      }
      step(cur)
      let sent = false
      try {
        // the guard and algosdk load with the first trade, not with the page; the wallet stack too if it
        // has not yet (lib/wallet.ts). The group is built for, checked against and signed by the loaded
        // wallet's active account: the address shown before it loaded comes from the saved state
        const [guard, wallet] = await Promise.all([import('./txGuard'), ensureWallet()])
        const me = wallet.activeAddress
        if (!me) throw new Error('Connect a wallet first')
        let req = typeof body === 'function' ? await body() : body
        // one automatic second try at most (rebuildFor): a fresh quote, checked and signed again
        let retried = false
        for (;;) {
          try {
            // the referral link's code goes with every swap that carries the Terminal fee (lib/referral.ts)
            const ref = REF_METHODS.has(method) ? storedRef() : null
            const quote = await api.build(method, { sender: me, ...req, ...(ref !== null ? { ref } : {}) })
            step({ phase: 'signing', quote, result: null, error: null })
            const group = quote.txns.map(b64)
            const assetId = asset === undefined ? undefined : BigInt(asset)
            // the browser checks what the API built before the wallet sees it (lib/txGuard.ts): it throws
            // GroupRefused, and the wallet is never asked
            await guard.checkBuilt(method, req, group, quote.signIndexes, me, assetId)
            const signed = await wallet.signTransactions(group, quote.signIndexes)
            const mine = quote.signIndexes.map((i) => signed[i])
            if (mine.some((s) => s == null)) throw new Error('The wallet did not sign every transaction.')
            step({ phase: 'sending', quote, result: null, error: null })
            sent = true
            const result = await api.submit(quote.quoteId, mine.map((s) => toB64(s!)))
            step({ phase: 'done', quote, result, error: null })
            return result
          } catch (e) {
            const again = retried ? null : rebuildFor(method, e, req)
            if (again === null) throw e
            // the node or the API refused the group before it ran: nothing was sent
            retried = true
            sent = false
            req = again
            step({ phase: 'building', quote: null, result: null, error: null })
          }
        }
      } catch (e) {
        step({ ...cur, phase: 'error', error: explainError(e, sent) })
        return null
      } finally {
        inFlight.current = false
      }
    },
    [activeAddress],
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
    if (e.code === 'launch_raced') return LAUNCH_RACED
    if (e.code === 'falcon_rebuild') return humanError('falcon_rebuild')
    return humanContract(e.message)
  }
  if (/4001|reject|cancel|closed/i.test(raw)) return 'You cancelled in the wallet. Nothing was sent.'
  if (/failed to fetch|network|load failed/i.test(raw)) {
    return sent ? 'The connection dropped after signing. It may still land: check your wallet before trying again.' : 'No connection to Qwoop right now. Nothing was sent; try again in a moment.'
  }
  return sent ? `${raw || 'Something went wrong'}. Check your wallet before trying again.` : `${raw || 'Something went wrong'}. Nothing was sent.`
}

const LAUNCH_RACED = 'Another token launched at the same moment. Nothing was sent; build it again.'

/** A launch that lost the race for its launch id: the node refused the box it named, nothing ran. */
const launchRaced = (e: ApiError) => e.code === 'launch_raced' || /invalid Box reference|another token launched at the same moment/i.test(e.message)

/**
 * The body for one automatic second try, or null for none: a launch another launch beat to its
 * launch id (the same body again, a fresh quote names the next id), and a Falcon account the quote
 * was not built for (the same body with falcon on). Only for a refusal the API or the node gave
 * before anything ran (4xx); the wallet is asked to sign again.
 */
export function rebuildFor(method: string, e: unknown, body: Record<string, unknown>): Record<string, unknown> | null {
  if (!(e instanceof ApiError) || e.status < 400 || e.status >= 500) return null
  if (method === 'launch' && launchRaced(e)) return body
  if (e.code === 'falcon_rebuild') return { ...body, falcon: true }
  return null
}

/** The contract's own messages, said plainly. */
export function humanContract(m: string): string {
  const words: [RegExp, string][] = [
    [/invalid Box reference|launch_raced|another token launched/i, LAUNCH_RACED],
    [/chain_moved|chain changed while you were signing/i, 'The chain changed while you were signing. Nothing was sent; build it again.'],
    [/^slippage$|minOut|slippage/i, 'The price moved more than your slippage limit. Nothing was sent; check the new quote and try again.'],
    [/insufficient balance|sell exceeds circulating/i, 'That is more than you hold here.'],
    [/overspend|below (its )?minimum balance/i, 'Not enough ALGO in your wallet for this, the deposits the chain asks for included.'],
    [/window closed/i, 'The Window has closed. The token now trades on its curve.'],
    [/window open/i, 'The Window is still open: deposit now, trading starts when it closes.'],
    [/window wallet cap/i, 'That is above the Window cap per wallet.'],
    [/the creator buys at launch/i, 'You launched this token, so you cannot deposit in its Window. Your buy at launch, if any, was your early share; after the Window you can trade on the curve like anyone.'],
    [/creator buy cap/i, `Your first buy is above the cap: at most ${Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / 1e6} ALGO, 2% of the supply.`],
    [/buy below minimum/i, 'Your first buy must be at least 0.1 ALGO, or 0 for none.'],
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
