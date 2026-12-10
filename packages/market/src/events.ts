/**
 * QwoopFactory ARC-28 events, decoded from app call logs.
 *
 * The specs mirror contracts/smart_contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json and
 * qwoop_factory_v2/QwoopFactoryV2.arc56.json (one table for every factory version: events are told
 * apart by selector, and an event keeps its signature across versions); tests in contracts/ decode
 * the logs the contracts really emit and compare the specs with both ARC-56 files, so a changed
 * event cannot drift silently.
 */

import { type AbiType, type TsOf, decodeTuple, eventSelector } from './abi.js'

export const FACTORY_EVENT_SPECS = {
  Launched: [
    ['launchId', 'uint64'],
    ['asset', 'uint64'],
    ['creator', 'address'],
    // The creator's first buy, gross microAlgo (0 = none). Factories that emit CreatorBought run it
    // in the launch call, before the window; older factories made it the creator's window deposit
    // (same bytes and selector, the field was called creatorDeposit there).
    ['creatorBuy', 'uint64'],
    ['round', 'uint64'],
  ],
  // The creator's first buy, executed in the launch call right after Launched, on the fresh curve,
  // before the window: like a Traded buy, but its tokens stay locked in the curve until graduation.
  CreatorBought: [
    ['asset', 'uint64'],
    ['creator', 'address'],
    ['algo', 'uint64'],
    ['tokens', 'uint64'],
    ['feeCreator', 'uint64'],
    ['feePlatform', 'uint64'],
    ['feeLiquidity', 'uint64'],
    ['realAlgo', 'uint64'],
    ['tokenReserve', 'uint64'],
  ],
  Deposited: [
    ['asset', 'uint64'],
    ['depositor', 'address'],
    ['amount', 'uint64'],
    ['walletTotal', 'uint64'],
    ['windowTotal', 'uint64'],
  ],
  WindowSettled: [
    ['asset', 'uint64'],
    ['deposits', 'uint64'],
    ['algoSpent', 'uint64'],
    ['tokens', 'uint64'],
    ['refund', 'uint64'],
    ['feeCreator', 'uint64'],
    ['feePlatform', 'uint64'],
    ['feeLiquidity', 'uint64'],
    ['realAlgo', 'uint64'],
    ['tokenReserve', 'uint64'],
  ],
  WindowClaimed: [
    ['asset', 'uint64'],
    ['holder', 'address'],
    ['deposit', 'uint64'],
    ['tokens', 'uint64'],
    ['refund', 'uint64'],
    ['locked', 'bool'],
  ],
  Traded: [
    ['asset', 'uint64'],
    ['trader', 'address'],
    ['isBuy', 'bool'],
    ['algo', 'uint64'],
    ['tokens', 'uint64'],
    ['feeCreator', 'uint64'],
    ['feePlatform', 'uint64'],
    ['feeLiquidity', 'uint64'],
    ['realAlgo', 'uint64'],
    ['tokenReserve', 'uint64'],
  ],
  CurveCompleted: [
    ['asset', 'uint64'],
    ['realAlgo', 'uint64'],
    ['tokenReserve', 'uint64'],
    ['liquidityFund', 'uint64'],
  ],
  Graduated: [
    ['asset', 'uint64'],
    ['pool', 'address'],
    ['lpAsset', 'uint64'],
    ['lpLocked', 'uint64'],
    ['poolAlgo', 'uint64'],
    ['poolTokens', 'uint64'],
    ['lockedTokens', 'uint64'],
    ['reward', 'uint64'],
  ],
  Harvested: [
    ['asset', 'uint64'],
    ['lpRemoved', 'uint64'],
    ['algo', 'uint64'],
    ['creator', 'uint64'],
    ['platform', 'uint64'],
    ['burned', 'uint64'],
  ],
  TokensClaimed: [
    ['asset', 'uint64'],
    ['holder', 'address'],
    ['amount', 'uint64'],
  ],
  // qwoop-factory/2 (window vesting, 6 Dec): WindowClaimed is emitted once per depositor with the
  // whole share (owned, but unlocking over 48 h); each release of window tokens (a sell on the
  // curve or an ASA claim) logs WindowUnlocked, and claimTokens logs TokensClaimedVested instead of
  // TokensClaimed: `vesting` is what the holder still has in the factory afterwards.
  WindowUnlocked: [
    ['asset', 'uint64'],
    ['holder', 'address'],
    ['amount', 'uint64'],
    ['released', 'uint64'],
    ['share', 'uint64'],
  ],
  TokensClaimedVested: [
    ['asset', 'uint64'],
    ['holder', 'address'],
    ['amount', 'uint64'],
    ['vesting', 'uint64'],
  ],
  CreatorClaimed: [
    ['asset', 'uint64'],
    ['creator', 'address'],
    ['amount', 'uint64'],
  ],
  PlatformSwept: [
    ['platform', 'address'],
    ['amount', 'uint64'],
  ],
  // the factory's own ALGO and its consensus keys (4 Dec): no token, no holder moves
  SurplusSwept: [['amount', 'uint64'], ['to', 'address']],
  NodeOnline: [
    ['operator', 'address'],
    ['voteFirst', 'uint64'],
    ['voteLast', 'uint64'],
    ['fee', 'uint64'],
  ],
  NodeOffline: [['operator', 'address']],
  NodeOperatorSet: [['operator', 'address']],
} as const satisfies Record<string, readonly (readonly [string, AbiType])[]>

type Specs = typeof FACTORY_EVENT_SPECS
export type FactoryEventName = keyof Specs

export type FactoryEventOf<N extends FactoryEventName> = { readonly name: N } & {
  readonly [P in Specs[N][number] as P[0]]: TsOf<P[1]>
}

export type FactoryEvent = { [N in FactoryEventName]: FactoryEventOf<N> }[FactoryEventName]

export function eventSignature(name: FactoryEventName): string {
  return `${name}(${FACTORY_EVENT_SPECS[name].map(([, t]) => t).join(',')})`
}

const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

const BY_SELECTOR = new Map<string, FactoryEventName>(
  (Object.keys(FACTORY_EVENT_SPECS) as FactoryEventName[]).map((name) => [
    toHex(eventSelector(name, FACTORY_EVENT_SPECS[name].map(([, t]) => t))),
    name,
  ]),
)

/**
 * Decodes one log line. Returns null for logs that are not factory events (ABI return values,
 * other apps). Throws if the selector matches but the body is malformed.
 */
export function decodeFactoryLog(log: Uint8Array): FactoryEvent | null {
  if (log.length < 4) return null
  const name = BY_SELECTOR.get(toHex(log.subarray(0, 4)))
  if (name === undefined) return null
  const spec = FACTORY_EVENT_SPECS[name]
  const values = decodeTuple(
    spec.map(([, t]) => t),
    log.subarray(4),
  )
  const event: Record<string, bigint | string | boolean> = { name }
  spec.forEach(([field], i) => {
    event[field] = values[i] as bigint | string | boolean
  })
  return event as FactoryEvent
}

/** Decodes every factory event in a transaction's logs, in order. */
export function decodeFactoryLogs(logs: readonly Uint8Array[]): FactoryEvent[] {
  const out: FactoryEvent[] = []
  for (const log of logs) {
    const e = decodeFactoryLog(log)
    if (e !== null) out.push(e)
  }
  return out
}

/** QwoopBuyback ARC-28 events (contracts/smart_contracts/artifacts/qwoop_buyback/QwoopBuyback.arc56.json). */
export const BUYBACK_EVENT_SPECS = {
  Poked: [
    ['round', 'uint64'],
    ['treasuryCut', 'uint64'],
    ['spent', 'uint64'],
    ['onCurve', 'bool'],
    ['burned', 'uint64'],
    ['reward', 'uint64'],
  ],
} as const satisfies Record<string, readonly (readonly [string, AbiType])[]>

type BuybackSpecs = typeof BUYBACK_EVENT_SPECS
export type BuybackEventName = keyof BuybackSpecs
export type BuybackEventOf<N extends BuybackEventName> = { readonly name: N } & {
  readonly [P in BuybackSpecs[N][number] as P[0]]: TsOf<P[1]>
}
export type BuybackEvent = { [N in BuybackEventName]: BuybackEventOf<N> }[BuybackEventName]

const POKED_SELECTOR = toHex(eventSelector('Poked', BUYBACK_EVENT_SPECS.Poked.map(([, t]) => t)))

/** Decodes one QwoopBuyback log line; null for anything else. */
export function decodeBuybackLog(log: Uint8Array): BuybackEvent | null {
  if (log.length < 4 || toHex(log.subarray(0, 4)) !== POKED_SELECTOR) return null
  const spec = BUYBACK_EVENT_SPECS.Poked
  const values = decodeTuple(
    spec.map(([, t]) => t),
    log.subarray(4),
  )
  const event: Record<string, bigint | string | boolean> = { name: 'Poked' }
  spec.forEach(([field], i) => {
    event[field] = values[i] as bigint | string | boolean
  })
  return event as BuybackEvent
}

/**
 * QwoopBuybackV2 ARC-28 events (contracts/smart_contracts/artifacts/qwoop_buyback_v2/QwoopBuybackV2.arc56.json).
 * Observed (cumulative:byte[], at:uint64) is left out: nothing off-chain needs it, and the decoder
 * reads static types only.
 */
export const BUYBACK_V2_EVENT_SPECS = {
  Poked: [
    ['round', 'uint64'],
    ['treasuryCut', 'uint64'],
    ['spent', 'uint64'],
    ['burnSpend', 'uint64'],
    ['lpSpend', 'uint64'],
    ['lpAdded', 'uint64'],
    ['burned', 'uint64'],
    ['reward', 'uint64'],
  ],
  Harvested: [
    ['lpRemoved', 'uint64'],
    ['algo', 'uint64'],
    ['burned', 'uint64'],
  ],
  TokenSet: [
    ['asset', 'uint64'],
    ['lpAsset', 'uint64'],
    ['pool', 'address'],
    ['anchor', 'uint64'],
  ],
} as const satisfies Record<string, readonly (readonly [string, AbiType])[]>

type BuybackV2Specs = typeof BUYBACK_V2_EVENT_SPECS
export type BuybackV2EventName = keyof BuybackV2Specs
export type BuybackV2EventOf<N extends BuybackV2EventName> = { readonly name: `${N}V2` } & {
  readonly [P in BuybackV2Specs[N][number] as P[0]]: TsOf<P[1]>
}
/** Named PokedV2, HarvestedV2, TokenSetV2, so they never mix with the first buyback's Poked. */
export type BuybackV2Event = { [N in BuybackV2EventName]: BuybackV2EventOf<N> }[BuybackV2EventName]

const BUYBACK_V2_BY_SELECTOR = new Map(
  (Object.keys(BUYBACK_V2_EVENT_SPECS) as BuybackV2EventName[]).map((name) => [
    toHex(eventSelector(name, BUYBACK_V2_EVENT_SPECS[name].map(([, t]) => t))),
    name,
  ]),
)

/** Decodes one QwoopBuybackV2 log line; null for anything else (Observed included). */
export function decodeBuybackV2Log(log: Uint8Array): BuybackV2Event | null {
  if (log.length < 4) return null
  const name = BUYBACK_V2_BY_SELECTOR.get(toHex(log.subarray(0, 4)))
  if (name === undefined) return null
  const spec = BUYBACK_V2_EVENT_SPECS[name]
  const values = decodeTuple(
    spec.map(([, t]) => t),
    log.subarray(4),
  )
  const event: Record<string, bigint | string | boolean> = { name: `${name}V2` }
  spec.forEach(([field], i) => {
    event[field] = values[i] as bigint | string | boolean
  })
  return event as BuybackV2Event
}
