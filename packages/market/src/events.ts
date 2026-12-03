/**
 * QwoopFactory ARC-28 events, decoded from app call logs.
 *
 * The specs mirror contracts/smart_contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json;
 * a test in contracts/ decodes the logs the contract really emits and compares the specs with
 * the ARC-56 file, so a changed event cannot drift silently.
 */

import { type AbiType, type TsOf, decodeTuple, eventSelector } from './abi.js'

export const FACTORY_EVENT_SPECS = {
  Launched: [
    ['asset', 'uint64'],
    ['creator', 'address'],
    ['creatorDeposit', 'uint64'],
    ['round', 'uint64'],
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
  CreatorClaimed: [
    ['asset', 'uint64'],
    ['creator', 'address'],
    ['amount', 'uint64'],
  ],
  PlatformSwept: [
    ['platform', 'address'],
    ['amount', 'uint64'],
  ],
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
