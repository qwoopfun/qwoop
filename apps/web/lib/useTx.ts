'use client'

import { useWallet } from '@txnlab/use-wallet-react'
import algosdk from 'algosdk'
import { useCallback, useRef, useState } from 'react'
import { ApiError, NETWORK, type TxQuote, type TxResult, api, humanError } from './api'
import * as C from '@qwoop/curve'
import { thesisNote } from '@qwoop/market'
import { ChainUnreadable, GENESIS, readAssetLabels, readCurve, readPool, tradeState } from './chain'
import { GroupRefused, type Intent, KNOWN_APPS, checkGroup, minOutFloor, tinymanPool } from './guard'
import { isLockerMethod } from './locker'
import { checkLockerGroup, lockerIntent } from './lockerGuard'
import { tinymanOut } from './market'
import { storedRef } from './referral'
import { qwoopAssetKnown, qwoopDepositRefused } from './reserved'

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
        let req = typeof body === 'function' ? await body() : body
        // one automatic second try at most (rebuildFor): a fresh quote, checked and signed again
        let retried = false
        for (;;) {
          try {
            // the referral link's code goes with every swap that carries the Terminal fee (lib/referral.ts)
            const ref = REF_METHODS.has(method) ? storedRef() : null
            const quote = await api.build(method, { sender: activeAddress, ...req, ...(ref !== null ? { ref } : {}) })
            setState({ phase: 'signing', quote, result: null, error: null })
            const group = quote.txns.map(b64)
            const assetId = asset === undefined ? undefined : BigInt(asset)
            // the browser checks what the API built before the wallet sees it (lib/guard.ts), against
            // what the user asked for and the price it reads from the chain itself (lib/chain.ts)
            const gh = GENESIS[NETWORK]
            const genesis = gh ? { genesisHash: gh } : {}
            if (isLockerMethod(method)) checkLockerGroup(group, quote.signIndexes, activeAddress, lockerIntent(method, req), genesis)
            else checkGroup(group, quote.signIndexes, activeAddress, undefined, NETWORK !== 'localnet', assetId, { intent: await intentFor(method, req, assetId, group), ...genesis })
            const signed = await signTransactions(group, quote.signIndexes)
            const mine = quote.signIndexes.map((i) => signed[i])
            if (mine.some((s) => s == null)) throw new Error('The wallet did not sign every transaction.')
            setState({ phase: 'sending', quote, result: null, error: null })
            sent = true
            const result = await api.submit(quote.quoteId, mine.map((s) => toB64(s!)))
            setState({ phase: 'done', quote, result, error: null })
            return result
          } catch (e) {
            const again = retried ? null : rebuildFor(method, e, req)
            if (again === null) throw e
            // the node or the API refused the group before it ran: nothing was sent
            retried = true
            sent = false
            req = again
            setState({ phase: 'building', quote: null, result: null, error: null })
          }
        }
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
  // The floor of a curve trade. A trade the curve math refuses (curve complete, too small, above a
  // cap) gets floor 1 because the contract refuses it too; a curve the browser cannot price refuses the trade.
  const curveFloor = (quote: () => bigint): bigint => {
    try {
      return quote()
    } catch (e) {
      if (e instanceof C.CurveError && e.code !== 'INVALID_STATE' && e.code !== 'INVALID_PARAMS') return 1n
      throw new GroupRefused('This launch could not be priced from the chain, so the trade was not signed. Nothing was sent.')
    }
  }
  // one more try after a short wait: a public node that rate-limits or lags a round for a moment must not
  // cost a deposit in a ~28 s Window
  const twice = async <T,>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read()
    } catch (e) {
      if (!(e instanceof ChainUnreadable)) throw e
      await new Promise((r) => setTimeout(r, 500))
      return read()
    }
  }
  const curve = async (k: { factory: bigint; launchId: bigint }) => {
    if (!chain) return null
    const c = await twice(() => readCurve(NETWORK, k.factory, k.launchId)).catch((e) => {
      throw e instanceof ChainUnreadable ? unreadable() : e
    })
    if (assetId !== undefined && c.asset !== assetId) throw new GroupRefused('This launch is for another token than the one on screen. Nothing was sent.')
    return c
  }
  switch (method) {
    case 'deposit': {
      const k = launch()
      // the curve box proves the launch is the token on screen (the route's asset), like a buy or a sell
      const c = await curve(k)
      if (c !== null && !qwoopAssetKnown()) {
        // until the $QWOOP id is set, a launch whose ticker reads as QWOOP takes deposits only if the team made it;
        // its ticker and name are read from the ASA itself, not from the API
        const labels = await twice(() => readAssetLabels(NETWORK, c.asset)).catch((e) => {
          throw e instanceof ChainUnreadable ? unreadable() : e
        })
        if (qwoopDepositRefused(labels.unitName, labels.name, { creator: c.creator, factoryAppId: k.factory.toString() })) {
          throw new GroupRefused('This is not the official $QWOOP launch. Nothing was sent.')
        }
      }
      return { kind: 'deposit', ...k, amount: big(body.amount, 'amount') }
    }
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
    case 'launch': {
      // what the launch form sent, read the way the API reads it (apps/api/src/routes/tx.ts): name and
      // ticker trimmed, the URL as it is, the hash base64, the About in the shared thesis note
      const text = (v: unknown, what: string): string => {
        if (typeof v !== 'string') throw new GroupRefused(`The site could not read the ${what} of this launch. Nothing was sent.`)
        return v
      }
      let metadataHash: Uint8Array
      try {
        metadataHash = b64(text(body.metadataHash, 'image hash'))
      } catch (e) {
        if (e instanceof GroupRefused) throw e
        throw new GroupRefused('The site could not read the image hash of this launch. Nothing was sent.')
      }
      if (metadataHash.length !== 32) throw new GroupRefused('The site could not read the image hash of this launch. Nothing was sent.')
      const thesis = typeof body.thesis === 'string' && body.thesis.trim() !== '' ? body.thesis : null
      return {
        kind: 'launch',
        creatorBuy: body.creatorBuy === undefined ? 0n : big(body.creatorBuy, 'first buy'),
        name: text(body.name, 'name').trim(),
        unitName: text(body.unitName, 'ticker').trim(),
        url: text(body.url, 'image link'),
        metadataHash,
        ...(thesis !== null ? { note: thesisNote('launch', thesis) } : {}),
      }
    }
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
