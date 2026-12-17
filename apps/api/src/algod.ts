import { type BlockClock, latestBlockTime } from '@qwoop/market'
import algosdk from 'algosdk'

// the HTTP status of a node error, and whether it was a 404 (the account, box, holding or app is not there)
export { algodStatus, isNotFound } from '@qwoop/market'

/**
 * The error a route throws when the node could not be read (anything but a 404): a 503 "busy" the
 * client may retry, never a "not there" that would change what the group holds (an MBR paid twice,
 * an opt-in added to an account that has one).
 */
export function nodeBusy(): Error {
  return Object.assign(new Error('node_unavailable'), { statusCode: 503, publicError: 'busy' })
}

const ABI_RETURN = [0x15, 0x1f, 0x7c, 0x75]
/** A uint64 ABI return value (the last log: 151f7c75 + 8 bytes), or null when the call returned none. */
export function abiReturnU64(r: { logs?: Uint8Array[] }): bigint | null {
  const last = (r.logs ?? []).at(-1)
  if (last === undefined || last.length !== 12 || ABI_RETURN.some((b, i) => last[i] !== b)) return null
  return algosdk.bytesToBigInt(last.slice(4))
}

/**
 * The latest block's timestamp (unix seconds): what the contracts compare times with
 * (Global.latestTimestamp). It trails the wall clock by a few seconds; the wall clock stands in when
 * the node does not answer. Two algod reads, only when a group that needs it is built.
 */
export async function chainNow(algod: BlockClock): Promise<bigint> {
  try {
    return await latestBlockTime(algod)
  } catch {
    return BigInt(Math.floor(Date.now() / 1000))
  }
}

/** An app's counter (global "n", 0 when unset): the id its next lock, order or launch gets. */
export async function appCounter(algod: algosdk.Algodv2, appId: bigint): Promise<bigint> {
  const a = await algod.getApplicationByID(appId).do()
  for (const kv of a.params?.globalState ?? []) if (Buffer.from(kv.key).toString() === 'n') return BigInt(kv.value.uint)
  return 0n
}

/** An asset role address that is set (not missing, empty or the zero address). */
export const isSetAddress = (v: unknown): boolean => v !== undefined && v !== null && String(v) !== '' && String(v) !== algosdk.ALGORAND_ZERO_ADDRESS_STRING
