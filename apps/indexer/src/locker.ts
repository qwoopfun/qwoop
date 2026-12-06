import lockerSpec from '@qwoop/contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import type { Database } from '@qwoop/db'
import { type AbiType, decodeTuple, eventSelector } from '@qwoop/market'
import type algosdk from 'algosdk'
import type { Transaction } from 'kysely'

/**
 * QwoopLocker (contracts/smart_contracts/qwoop_locker): its ARC-28 events, decoded, and how they land
 * in qwoop.locks. The locker stands alone (no factory points at it), so it is read only when
 * QWOOP_LOCKER_APP_ID is set; without it nothing here runs.
 *
 * Events (the ARC-56 spec names them Locked / Unlocked / Extended; here they carry a Locker prefix so
 * they never share a name with a factory event in the outbox):
 *   Locked(id, owner, asset, amount, unlockAt)          a new lock: one row
 *   Extended(id, owner, previousUnlockAt, unlockAt)    the owner moved the unlock time later
 *   Unlocked(id, owner, asset, amount)                 the owner took the whole lock back
 * AssetOptedIn is not indexed: it only says the locker can now hold that ASA.
 */

export const LOCKER_EVENT_SPECS = {
  Locked: [['id', 'uint64'], ['owner', 'address'], ['asset', 'uint64'], ['amount', 'uint64'], ['unlockAt', 'uint64']],
  Unlocked: [['id', 'uint64'], ['owner', 'address'], ['asset', 'uint64'], ['amount', 'uint64']],
  Extended: [['id', 'uint64'], ['owner', 'address'], ['previousUnlockAt', 'uint64'], ['unlockAt', 'uint64']],
} as const satisfies Record<string, readonly (readonly [string, AbiType])[]>

export interface LockerLocked {
  name: 'LockerLocked'
  id: bigint
  owner: string
  asset: bigint
  amount: bigint
  unlockAt: bigint
}
export interface LockerUnlocked {
  name: 'LockerUnlocked'
  id: bigint
  owner: string
  asset: bigint
  amount: bigint
}
export interface LockerExtended {
  name: 'LockerExtended'
  id: bigint
  owner: string
  previousUnlockAt: bigint
  unlockAt: bigint
}
export type LockerEvent = LockerLocked | LockerUnlocked | LockerExtended

const types = (n: keyof typeof LOCKER_EVENT_SPECS): AbiType[] => LOCKER_EVENT_SPECS[n].map(([, t]) => t)
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const SELECTORS = new Map<string, keyof typeof LOCKER_EVENT_SPECS>(
  (Object.keys(LOCKER_EVENT_SPECS) as (keyof typeof LOCKER_EVENT_SPECS)[]).map((n) => [hex(eventSelector(n, types(n))), n]),
)

/** One QwoopLocker log line as an event, or null (a method's return value, AssetOptedIn, anything else). */
export function decodeLockerLog(log: Uint8Array): LockerEvent | null {
  if (log.length < 4) return null
  const n = SELECTORS.get(hex(log.subarray(0, 4)))
  if (n === undefined) return null
  let v: (bigint | string | boolean)[]
  try {
    v = decodeTuple(types(n), log.subarray(4))
  } catch {
    return null
  }
  switch (n) {
    case 'Locked':
      return { name: 'LockerLocked', id: v[0] as bigint, owner: v[1] as string, asset: v[2] as bigint, amount: v[3] as bigint, unlockAt: v[4] as bigint }
    case 'Unlocked':
      return { name: 'LockerUnlocked', id: v[0] as bigint, owner: v[1] as string, asset: v[2] as bigint, amount: v[3] as bigint }
    case 'Extended':
      return { name: 'LockerExtended', id: v[0] as bigint, owner: v[1] as string, previousUnlockAt: v[2] as bigint, unlockAt: v[3] as bigint }
  }
}

export const isLockerEvent = (e: { name: string }): e is LockerEvent => e.name === 'LockerLocked' || e.name === 'LockerUnlocked' || e.name === 'LockerExtended'

/** Unix seconds as the Date Postgres stores (timestamptz keeps whole seconds exactly). */
const at = (s: bigint) => new Date(Number(s) * 1000)

/** Where one locker event sits on chain (a subset of ChainEvent, so a test can write it by hand). */
export interface LockerChainEvent {
  txid: string
  eventIndex: number
  round: bigint
  time: Date
  appId: bigint
  event: LockerEvent
}

/**
 * Writes one locker event. Idempotent: a round applied twice changes nothing.
 *  - Locked inserts the lock's row once (the key is the locker app and the lock id);
 *  - Extended only ever moves unlock_at later (the contract refuses anything else), so applying it
 *    again, or an older extension after a newer one, finds nothing to change;
 *  - Unlocked marks the row withdrawn once.
 * Rounds are applied in chain order, so a lock's row exists before its extension or withdrawal; the
 * tail read again on each pass (indexer.ts) brings events a lagging node left out of the newest
 * rounds, never an older Locked after a newer event of the same lock.
 * Returns whether something new was written (the caller then publishes it to the outbox).
 */
export async function applyLockerEvent(trx: Transaction<Database>, e: LockerChainEvent): Promise<boolean> {
  const ev = e.event
  switch (ev.name) {
    case 'LockerLocked': {
      const r = await trx
        .insertInto('locks')
        .values({
          locker_app_id: e.appId, lock_id: ev.id, owner: ev.owner, asset_id: ev.asset, amount: ev.amount.toString(),
          unlock_at: at(ev.unlockAt), created_at: e.time, lock_txid: e.txid, lock_round: e.round,
        })
        .onConflict((oc) => oc.columns(['locker_app_id', 'lock_id']).doNothing())
        .executeTakeFirst()
      return r.numInsertedOrUpdatedRows === 1n
    }
    case 'LockerExtended': {
      const r = await trx
        .updateTable('locks')
        .set({ unlock_at: at(ev.unlockAt), extended_txid: e.txid, extended_round: e.round })
        .where('locker_app_id', '=', e.appId)
        .where('lock_id', '=', ev.id)
        .where('unlock_at', '<', at(ev.unlockAt))
        .executeTakeFirst()
      return r.numUpdatedRows === 1n
    }
    case 'LockerUnlocked': {
      const r = await trx
        .updateTable('locks')
        .set({ withdrawn_at: e.time, withdraw_txid: e.txid, withdraw_round: e.round })
        .where('locker_app_id', '=', e.appId)
        .where('lock_id', '=', ev.id)
        .where('withdrawn_at', 'is', null)
        .executeTakeFirst()
      return r.numUpdatedRows === 1n
    }
  }
}

/** The Qwoop launch of a locked ASA, if it is one: its page's live channel then hears about the lock. */
export async function launchOfLockedAsset(trx: Transaction<Database>, asset: bigint): Promise<{ factory: bigint; launchId: bigint } | null> {
  const row = await trx.selectFrom('launches').select(['factory_app_id', 'launch_id']).where('asset_id', '=', asset).executeTakeFirst()
  return row === undefined ? null : { factory: row.factory_app_id, launchId: row.launch_id }
}

/** The asset of a lock already stored (Extended does not name it). */
export async function assetOfLock(trx: Transaction<Database>, lockerAppId: bigint, lockId: bigint): Promise<bigint | null> {
  const row = await trx.selectFrom('locks').select('asset_id').where('locker_app_id', '=', lockerAppId).where('lock_id', '=', lockId).executeTakeFirst()
  return row?.asset_id ?? null
}


/** The locker's approval program as compiled into this build (its ARC-56). */
export const builtLockerApproval = (): Uint8Array => Buffer.from(lockerSpec.byteCode.approval, 'base64')

/**
 * What is wrong with QWOOP_LOCKER_APP_ID, in words; null when the app runs this build's locker code.
 * Any app can log bytes that look like a Locked event, so the indexer reads only the real locker.
 */
export async function lockerProblem(algod: algosdk.Algodv2, appId: bigint, built: Uint8Array = builtLockerApproval()): Promise<string | null> {
  let approval: Uint8Array | undefined
  try {
    approval = (await algod.getApplicationByID(appId).do()).params?.approvalProgram
  } catch (e) {
    const o = e as { status?: unknown; response?: { status?: unknown } } | null
    if (Number(o?.response?.status ?? o?.status) === 404) return `the locker ${appId} (QWOOP_LOCKER_APP_ID) does not exist on this node's network`
    throw e
  }
  if (approval === undefined || !Buffer.from(approval).equals(Buffer.from(built))) return `the locker ${appId} (QWOOP_LOCKER_APP_ID) runs other code than this build's QwoopLocker artifact`
  return null
}
