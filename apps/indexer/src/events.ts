import type { Signer } from '@qwoop/db'
import { type BuybackEvent, type BuybackV2Event, type FactoryEvent, createEventDecoder, decodeBuybackLog, decodeBuybackV2Log, decodeFactoryLog } from '@qwoop/market'
import { type LockerEvent, decodeLockerLog } from './locker.js'
import type { ChainTxn, IndexerTxn } from './scan.js'

/** QwoopRewards' Claimed(address,uint64,uint64): the cashback one claim paid out. */
export interface RewardsClaimed {
  name: 'RewardsClaimed'
  account: string
  amount: bigint
  total: bigint
}

/** One QwoopRewards log line as a Claimed event, or null (its other events are not indexed). */
export const decodeRewardsLog = createEventDecoder<RewardsClaimed>(
  {
    Claimed: [
      ['account', 'address'],
      ['amount', 'uint64'],
      ['total', 'uint64'],
    ],
  },
  { rename: () => 'RewardsClaimed' },
)

/**
 * A swap on a Tinyman v2 pool. Tinyman logs each value as `<name> %i` followed by 8 big-endian
 * bytes, and writes the pool's reserves after the swap to the pool account's local state, so the
 * price after every pool trade comes from the chain itself, not from a later algod read.
 */
export interface PoolSwap {
  name: 'PoolSwap'
  pool: string
  inputAsset: bigint
  inputAmount: bigint
  change: bigint
  outputAsset: bigint
  outputAmount: bigint
  /** Reserves after the swap (asset 1 is the token, asset 2 is ALGO), when the delta carries them. */
  reserve1: bigint | null
  reserve2: bigint | null
}

/** One decoded event with where it sits on chain. (txid, eventIndex) is its unique key. */
export interface ChainEvent {
  txid: string
  /** Position of this event among the events of its transaction (0, 1, ...). */
  eventIndex: number
  round: bigint
  /** Position of the transaction in its block: orders trades within a round. */
  offset: number
  time: Date
  sender: string
  note: Uint8Array
  /** The application that logged it (for a factory event: the factory that holds the launch). */
  appId: bigint
  event: FactoryEvent | BuybackEvent | BuybackV2Event | PoolSwap | RewardsClaimed | LockerEvent
  /** The transaction that logged the event (its inner transactions carry the ASA a launch created). */
  tx: ChainTxn
  /** How the user's own transaction was signed (the root of an inner call); null when not seen. */
  signer: Signer | null
}

export interface AppIds {
  /** Every QwoopFactory served, oldest first (the last is the current one). Old factories keep trading forever. */
  factories: readonly bigint[]
  /** QwoopBuyback, shared by every factory. */
  buyback: bigint
  /** QwoopBuybackV2: its pokes (into qwoop.pokes) and harvests. Omitted: not indexed. */
  buybackV2?: bigint
  /** Tinyman v2: swaps on the pools of graduated launches. Omitted: no pool trades. */
  tinyman?: bigint
  /** QwoopRewards: its Claimed events (the cashback paid). Omitted: claims are not indexed. */
  rewards?: bigint
  /** QwoopRewardsV2, the second factory's: its Claimed events too (same signature). Omitted: not indexed. */
  rewardsV2?: bigint
  /** QwoopLocker: its Locked / Extended / Unlocked events (locker.ts). Omitted: locks are not indexed. */
  locker?: bigint
}

/**
 * How a transaction was signed. A native Falcon-1024 account signs with pqsig, also when it signs a
 * delegated logic signature; any other logic signature (a smart signature account) is lsig, not
 * counted as post-quantum. Inner transactions carry no signature: pass the root.
 */
export function signerOf(tx: Pick<IndexerTxn, 'signature'>): Signer | null {
  const s = tx.signature
  if (!s) return null
  if (s.pqsig || s.logicsig?.pqsig) return 'pqsig'
  if (s.logicsig) return 'lsig'
  if (s.multisig) return 'msig'
  if (s.sig) return 'sig'
  return null
}

/** The transaction and every inner transaction under it, depth first, in execution order. */
export function flatten(tx: ChainTxn): ChainTxn[] {
  return [tx, ...(tx.innerTxns ?? []).flatMap(flatten)]
}

const ascii = (b: Uint8Array): string => new TextDecoder().decode(b)

/** Tinyman's `<name> %i` + uint64 logs, by name. */
function tinymanLogs(logs: readonly Uint8Array[]): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const log of logs) {
    if (log.length < 11) continue
    const name = ascii(log.subarray(0, log.length - 8))
    if (!name.endsWith(' %i')) continue
    out.set(name.slice(0, -3), new DataView(log.buffer, log.byteOffset + log.length - 8, 8).getBigUint64(0))
  }
  return out
}

/** True for a Tinyman app call whose first argument is `swap` (the Tinyman search's filter). */
export function isTinymanSwap(args: readonly Uint8Array[] | undefined): boolean {
  return args !== undefined && args.length > 0 && ascii(args[0]!) === 'swap'
}

export function decodeSwap(tx: ChainTxn): PoolSwap | null {
  const app = tx.applicationTransaction
  if (app === undefined || !isTinymanSwap(app.applicationArgs)) return null
  const pool = app.accounts?.[0]
  if (pool === undefined) return null
  const l = tinymanLogs(tx.logs ?? [])
  const need = ['input_asset_id', 'input_amount', 'change', 'output_asset_id', 'output_amount'] as const
  if (need.some((k) => !l.has(k))) return null
  const poolAddr = pool.toString()
  let reserve1: bigint | null = null
  let reserve2: bigint | null = null
  for (const d of tx.localStateDelta ?? []) {
    if (d.address.toString() !== poolAddr) continue
    for (const kv of d.delta) {
      // the indexer gives state keys base64-encoded
      const key = Buffer.from(kv.key, 'base64').toString('latin1')
      if (key === 'asset_1_reserves') reserve1 = kv.value.uint ?? null
      if (key === 'asset_2_reserves') reserve2 = kv.value.uint ?? null
    }
  }
  return {
    name: 'PoolSwap',
    pool: poolAddr,
    inputAsset: l.get('input_asset_id')!,
    inputAmount: l.get('input_amount')!,
    change: l.get('change')!,
    outputAsset: l.get('output_asset_id')!,
    outputAmount: l.get('output_amount')!,
    reserve1,
    reserve2,
  }
}

/** Every app id the launchpad's searches read (the configured ones): `searched` tells whether a root was one of their matches. */
export function searchedApps(apps: AppIds): bigint[] {
  return [...apps.factories, apps.buyback, apps.buybackV2, apps.rewards, apps.rewardsV2, apps.locker].filter((a): a is bigint => a !== undefined)
}

/**
 * Whether a root transaction is itself a match of one of the launchpad's searches (an app call to
 * one of its apps, or a Tinyman swap call). Only then did a pass that read every app at once take
 * the signer of an event inside it from the root (see decodeEvents).
 */
function rootSearched(root: IndexerTxn, apps: AppIds, ours: ReadonlySet<bigint>): boolean {
  for (const id of [root.createdApplicationIndex, root.applicationTransaction?.applicationId]) {
    if (id === undefined) continue
    if (ours.has(id)) return true
    if (apps.tinyman !== undefined && id === apps.tinyman && isTinymanSwap(root.applicationTransaction?.applicationArgs)) return true
  }
  return false
}

/**
 * Decodes the factories' and the buyback's events, and the swaps on Tinyman pools, from what the
 * searches matched (scan.ts). A transaction can show up both as a match and inside a matched parent
 * (an inner call), so events are keyed by the logging transaction's id and deduplicated. Inner
 * transactions get ids `<root>/inner/<n>` and their own offset in the block.
 *
 * `only`: the apps whose events this pass applies (a lane of the launchpad's indexing, indexer.ts);
 * default every app of `apps`. The signer of an event inside a root is the root's whenever that root
 * is a match of any of the launchpad's searches, whichever lane reads it, so a split into lanes
 * writes the same signer as one pass over every app did.
 */
export function decodeEvents(txns: readonly ChainTxn[], apps: AppIds, only?: ReadonlySet<bigint>): ChainEvent[] {
  const seen = new Set<string>()
  const out: ChainEvent[] = []
  const factories = new Set(apps.factories)
  const ours = new Set(searchedApps(apps))
  const reads = (id: bigint) => only === undefined || only.has(id)
  for (const top of txns) {
    for (const tx of flatten(top)) {
      const appId = tx.applicationTransaction?.applicationId ?? 0n
      if (!reads(appId)) continue
      // an app call that creates an app reports id 0 here: none of ours is created in the indexer's range
      const factory = factories.has(appId)
      const rewards = (apps.rewards !== undefined && appId === apps.rewards) || (apps.rewardsV2 !== undefined && appId === apps.rewardsV2)
      const locker = apps.locker !== undefined && appId === apps.locker
      const buybackV2 = apps.buybackV2 !== undefined && appId === apps.buybackV2
      const own = factory || appId === apps.buyback || buybackV2 || rewards || locker
      const tinyman = apps.tinyman !== undefined && appId === apps.tinyman
      if (!own && !tinyman) continue
      const logs = tx.logs ?? []
      if (logs.length === 0 || seen.has(tx.id)) continue
      seen.add(tx.id)
      const root = top.root
      const at = {
        txid: tx.id,
        round: tx.confirmedRound ?? top.confirmedRound ?? 0n,
        offset: tx.intraRoundOffset ?? top.intraRoundOffset ?? 0,
        time: new Date(Number(tx.roundTime ?? top.roundTime ?? 0) * 1000),
        sender: tx.sender,
        note: tx.note ?? new Uint8Array(),
        appId,
        tx,
        signer: signerOf(top) ?? signerOf(tx) ?? (root !== undefined && rootSearched(root, apps, ours) ? signerOf(root) : null),
      }
      if (tinyman) {
        const swap = decodeSwap(tx)
        if (swap !== null) out.push({ ...at, eventIndex: 0, event: swap })
        continue
      }
      let eventIndex = 0
      for (const log of logs) {
        const event = factory
          ? decodeFactoryLog(log)
          : rewards
            ? decodeRewardsLog(log)
            : locker
              ? decodeLockerLog(log)
              : buybackV2
                ? decodeBuybackV2Log(log)
                : decodeBuybackLog(log)
        if (event === null) continue
        out.push({ ...at, eventIndex: eventIndex++, event })
      }
    }
  }
  // chain order: round, then the position in the block, then the order of events in the transaction
  out.sort((a, b) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.offset - b.offset))
  return out
}
