/**
 * The checks every group the API builds goes through before the wallet sees it (lib/useTx.ts loads
 * this module with the first trade, so algosdk and the guards stay off pages that only show tokens).
 */
import * as C from '@qwoop/curve'
import { type PactPool, pactSwapOut, thesisNote } from '@qwoop/market'
import algosdk from 'algosdk'
import { NETWORK } from './api'
import { ChainUnreadable, GENESIS, readAssetLabels, readCurve, readPactPool, readPool, tradeState } from './chain'
import { GroupRefused, type Intent, KNOWN_APPS, checkGroup, minOutFloor, tinymanPool } from './guard'
import { isLockerMethod } from './locker'
import { checkLockerGroup, lockerIntent } from './lockerGuard'
import { tinymanOut } from './market'
import { qwoopAssetKnown, qwoopDepositRefused } from './reserved'

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/**
 * Refuses (GroupRefused) a group the user should not sign: a locker group against what the locker
 * button asked (lib/lockerGuard.ts), any other against what the user asked for and the price the
 * browser reads from the chain itself (lib/guard.ts, lib/chain.ts).
 */
export async function checkBuilt(method: string, req: Record<string, unknown>, group: Uint8Array[], signIndexes: number[], me: string, assetId: bigint | undefined): Promise<void> {
  const gh = GENESIS[NETWORK]
  const genesis = gh ? { genesisHash: gh } : {}
  if (isLockerMethod(method)) return checkLockerGroup(group, signIndexes, me, lockerIntent(method, req), genesis)
  const pact = await pactPoolInGroup(method, group, assetId)
  checkGroup(group, signIndexes, me, undefined, NETWORK !== 'localnet', assetId, { intent: await intentFor(method, req, assetId, group, pact), ...genesis, ...(pact !== null ? { pactPool: pact.app } : {}) })
}

/**
 * The Pact pool a Terminal trade calls, checked on chain to be Pact's own pool of the chosen token,
 * or null when the group calls none. Only a marketBuy/marketSell on a mainnet build may call one: the
 * app is the one app call that is no Qwoop or Tinyman contract (the guard refuses any other).
 */
async function pactPoolInGroup(method: string, group: Uint8Array[], assetId: bigint | undefined): Promise<PactPool | null> {
  if ((method !== 'marketBuy' && method !== 'marketSell') || KNOWN_APPS.pact == null || assetId === undefined) return null
  const known = new Set([...KNOWN_APPS.factories, KNOWN_APPS.rewards, KNOWN_APPS.tinyman].filter((a): a is bigint => a !== null))
  const others = new Set<bigint>()
  for (const b of group) {
    const t = algosdk.decodeUnsignedTransaction(b)
    if (t.type === algosdk.TransactionType.appl && t.applicationCall !== undefined && !known.has(t.applicationCall.appIndex)) others.add(t.applicationCall.appIndex)
  }
  if (others.size !== 1) return null
  return readPactPool(NETWORK, [...others][0]!, assetId).catch((e) => {
    throw e instanceof ChainUnreadable ? unreadable() : e
  })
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
export async function intentFor(method: string, body: Record<string, unknown>, assetId: bigint | undefined, group: Uint8Array[], pact: PactPool | null = null): Promise<Intent> {
  const slip = typeof body.slippageBps === 'number' ? body.slippageBps : 100
  const chain = NETWORK !== 'localnet'
  const launch = () => ({ factory: big(body.factoryAppId, 'factory'), launchId: big(body.launchId, 'launch') })
  const pool = async (side: 'buy' | 'sell', amountIn: bigint): Promise<Intent> => {
    if (assetId === undefined || KNOWN_APPS.tinyman === null) throw new GroupRefused('The site does not know which token this trade is for. Nothing was sent.')
    let floor = 1n
    if (chain && pact !== null) {
      // a Pact pool, read fresh from the chain by pactPoolInGroup; same fee rules as below
      const est = side === 'buy' ? pactSwapOut(pact, true, amountIn - amountIn / 100n) : pactSwapOut(pact, false, amountIn)
      floor = minOutFloor(est, slip)
    } else if (chain) {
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
