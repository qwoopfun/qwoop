'use client'

import { useWallet } from '@txnlab/use-wallet-react'
import algosdk from 'algosdk'
import { useCallback, useRef, useState } from 'react'
import { ApiError, NETWORK, type TxQuote, type TxResult, api } from './api'
import * as C from '@qwoop/curve'
import { ChainUnreadable, GENESIS, readCurve, readPool, tradeState } from './chain'
import { GroupRefused, type Intent, KNOWN_APPS, checkGroup, minOutFloor, tinymanPool } from './guard'
import { tinymanOut } from './market'
import { storedRef } from './referral'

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
        // the referral link's code goes with every swap that carries the Terminal fee (lib/referral.ts)
        const ref = REF_METHODS.has(method) ? storedRef() : null
        const quote = await api.build(method, { sender: activeAddress, ...body, ...(ref !== null ? { ref } : {}) })
        setState({ phase: 'signing', quote, result: null, error: null })
        const group = quote.txns.map(b64)
        const assetId = asset === undefined ? undefined : BigInt(asset)
        // the browser checks what the API built before the wallet sees it (lib/guard.ts), against
        // what the user asked for and the price it reads from the chain itself (lib/chain.ts)
        const intent = await intentFor(method, body, assetId, group)
        checkGroup(group, quote.signIndexes, activeAddress, undefined, NETWORK !== 'localnet', assetId, { intent, ...(GENESIS[NETWORK] ? { genesisHash: GENESIS[NETWORK] } : {}) })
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

const big = (v: unknown, what: string): bigint => {
  if (typeof v === 'bigint') return v
  if ((typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return BigInt(v)
  throw new GroupRefused(`The site could not read the ${what} of this trade. Nothing was sent.`)
}
const unreadable = () => new GroupRefused('The price could not be read from the chain to check this trade. Nothing was sent; try again in a moment.')

/**
 * What the user asked for, from the button's own request (never from the API's answer), with the
 * minimum output floor worked out here from the chain. A pool trade reads the pool's reserves, a
 * curve trade reads the launch's curve box (which also proves the launch is the token on screen).
 * On LocalNet there is no public node: the floor is 1 there.
 */
export async function intentFor(method: string, body: Record<string, unknown>, assetId: bigint | undefined, group: Uint8Array[]): Promise<Intent> {
  const slip = typeof body.slippageBps === 'number' ? body.slippageBps : 100
  const chain = NETWORK !== 'localnet'
  const launch = () => ({ factory: big(body.factoryAppId, 'factory'), launchId: big(body.launchId, 'launch') })
  const pool = async (side: 'buy' | 'sell', amountIn: bigint): Promise<Intent> => {
    if (assetId === undefined || KNOWN_APPS.tinyman === null) throw new GroupRefused('The site does not know which token this trade is for. Nothing was sent.')
    let floor = 1n
    if (chain) {
      const p = await readPool(NETWORK, KNOWN_APPS.tinyman, tinymanPool(KNOWN_APPS.tinyman, assetId), assetId).catch((e) => {
        throw e instanceof ChainUnreadable ? unreadable() : e
      })
      // a buy pays the Terminal fee (at most 1%) out of the ALGO given; the swap's minimum is in tokens.
      // a sell's swap minimum is the gross ALGO out, before the fee
      const est = side === 'buy' ? tinymanOut(amountIn - amountIn / 100n, p.reserveAlgo, p.reserveAsset, p.feeBps) : tinymanOut(amountIn, p.reserveAsset, p.reserveAlgo, p.feeBps)
      floor = minOutFloor(est, slip)
    }
    return side === 'buy' ? { kind: 'poolBuy', algoIn: amountIn, minOutFloor: floor } : { kind: 'poolSell', tokensIn: amountIn, minOutFloor: floor }
  }
  // a Qwoop launch that graduated trades on its Tinyman pool, through the same buy/sell buttons
  const callsTinyman = () => {
    const tm = KNOWN_APPS.tinyman
    if (tm === null) return false
    return group.some((b) => {
      try {
        const t = algosdk.decodeUnsignedTransaction(b)
        return t.type === algosdk.TransactionType.appl && t.applicationCall?.appIndex === tm
      } catch {
        return false
      }
    })
  }
  // The floor of a curve trade. A trade the curve math refuses (curve complete, too small) gets
  // floor 1 because the contract refuses it too; a curve the browser cannot price refuses the trade.
  const curveFloor = (quote: () => bigint): bigint => {
    try {
      return quote()
    } catch (e) {
      if (e instanceof C.CurveError && e.code !== 'INVALID_STATE' && e.code !== 'INVALID_PARAMS') return 1n
      throw new GroupRefused('This launch could not be priced from the chain, so the trade was not signed. Nothing was sent.')
    }
  }
  const curve = async (k: { factory: bigint; launchId: bigint }) => {
    if (!chain) return null
    const c = await readCurve(NETWORK, k.factory, k.launchId).catch((e) => {
      throw e instanceof ChainUnreadable ? unreadable() : e
    })
    if (assetId !== undefined && c.asset !== assetId) throw new GroupRefused('This launch is for another token than the one on screen. Nothing was sent.')
    return c
  }
  switch (method) {
    case 'deposit':
      return { kind: 'deposit', ...launch(), amount: big(body.amount, 'amount') }
    case 'buy': {
      const k = launch()
      const algoIn = big(body.algoIn, 'amount')
      const c = await curve(k)
      if (c?.graduated || (c === null && callsTinyman())) return pool('buy', algoIn)
      let floor = 1n
      if (c !== null) floor = curveFloor(() => minOutFloor(C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState(c), algoIn).tokensOut, slip))
      return { kind: 'curveBuy', ...k, algoIn, minOutFloor: floor }
    }
    case 'sell': {
      const k = launch()
      const tokensIn = big(body.tokensIn, 'amount')
      const c = await curve(k)
      if (c?.graduated || (c === null && callsTinyman())) return pool('sell', tokensIn)
      let floor = 1n
      if (c !== null) floor = curveFloor(() => minOutFloor(C.quoteSell(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState(c), tokensIn, { exitOpen: c.completed }).algoOut, slip))
      return { kind: 'curveSell', ...k, tokensIn, minOutFloor: floor }
    }
    case 'claimWindow':
    case 'claimTokens':
    case 'claimCreatorFees':
      return { kind: method, ...launch() }
    case 'launch':
      return { kind: 'launch', creatorDeposit: body.creatorDeposit === undefined ? 0n : big(body.creatorDeposit, 'first buy') }
    case 'claimRewards':
      return { kind: 'claimRewards' }
    case 'marketBuy':
      return pool('buy', big(body.algoIn, 'amount'))
    case 'marketSell':
      return pool('sell', big(body.tokensIn, 'amount'))
    default:
      throw new GroupRefused(`The site does not know what "${method}" should do, so it will not sign it. Nothing was sent.`)
  }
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
