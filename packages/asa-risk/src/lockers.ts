/**
 * Decoders for the lockers in registry/lp-lockers.json: what a lock holds, for whom and until when.
 * Pure functions over what a ChainReader returns; each refuses (null) anything that does not have
 * the exact shape it knows, so an unknown layout is never read as a lock.
 */
import { createHash } from 'node:crypto'

const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const u64 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0)
const ZERO32 = new Uint8Array(32)
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

// ------------------------------------------------------------------------------------------------
// Algorand addresses (base32 of the public key and a 4-byte checksum), without an SDK

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

const sha512_256 = (data: Uint8Array) => new Uint8Array(createHash('sha512-256').update(data).digest())

export function encodeAddress(pk: Uint8Array): string {
  if (pk.length !== 32) throw new Error('an address is 32 bytes')
  const check = sha512_256(pk).slice(28)
  const all = new Uint8Array(36)
  all.set(pk)
  all.set(check, 32)
  return base32(all)
}

/** The address of a LogicSig program (escrow): SHA-512/256 of "Program" followed by the bytes. */
export function logicSigAddress(program: Uint8Array): string {
  const prefix = new TextEncoder().encode('Program')
  const all = new Uint8Array(prefix.length + program.length)
  all.set(prefix)
  all.set(program, prefix.length)
  return encodeAddress(sha512_256(all))
}

export const ZERO_ADDRESS = encodeAddress(ZERO32)

/** An application's account: SHA-512/256 of "appID" followed by the id as uint64. */
export function applicationAddress(appId: bigint): string {
  const all = new Uint8Array(13)
  all.set(new TextEncoder().encode('appID'))
  new DataView(all.buffer).setBigUint64(5, appId)
  return encodeAddress(sha512_256(all))
}

// ------------------------------------------------------------------------------------------------

export interface Lock {
  assetId: bigint
  /** Who can take the tokens out when the lock ends; null on a burn (never released). */
  owner: string | null
  /** What the lock says it holds. The custody account's balance is the authority, read apart. */
  amount: bigint
  /** Unix seconds when the first tokens can leave; null on a burn. */
  unlockAt: bigint | null
  burn: boolean
}

/** Qwoop Locker box 'l' + uint64: owner(32) | asset | amount | unlockAt | createdAt. */
export function decodeQwoopLockBox(value: Uint8Array): (Lock & { createdAt: bigint }) | null {
  if (value.length !== 64) return null
  const owner = value.slice(0, 32)
  return {
    assetId: u64(value, 32),
    owner: encodeAddress(owner),
    amount: u64(value, 40),
    unlockAt: u64(value, 48),
    createdAt: u64(value, 56),
    burn: false,
  }
}

/** The Vestige vault programs and where each keeps its fields in keys 0x00 || 0x01 (read from all 1,345 vaults). */
export const VESTIGE_VAULT_LAYOUTS: Record<string, { length: number; initial: number; released: number; nextRelease: number; timePerStep: number; type: number }> = {
  // 963 vaults
  '2dd88f58567442f67a95494421c4a08b5aa8c6037d7cffa1897b9c0fb6cecab0': { length: 228, initial: 112, released: 96, nextRelease: 121, timePerStep: 137, type: 152 },
  // 382 vaults
  'ad7dfe847c7bdef6b3ecc37f2c63b1a8f4e5e64ef7fca00cd806346a358d5e30': { length: 211, initial: 104, released: 88, nextRelease: 113, timePerStep: 129, type: 144 },
}

export type VestigeKind = 'single' | 'interval' | 'halving'

export interface VestigeVault extends Lock {
  kind: VestigeKind
  /** Tokens put in at creation, and those the claimer has taken so far. */
  initial: bigint
  released: bigint
  timePerStep: bigint
}

/**
 * A Vestige vault from its approval program's hash and its global state (keys and byte values in
 * base64, as ChainReader gives them). A burn vault has the zero address as claimer and is never released.
 */
export function decodeVestigeVault(approvalSha256: string, globalState: Record<string, bigint | string>): VestigeVault | null {
  const layout = VESTIGE_VAULT_LAYOUTS[approvalSha256]
  const a = globalState['AA==']
  const b = globalState['AQ==']
  if (!layout || typeof a !== 'string' || typeof b !== 'string') return null
  const ab = b64(a)
  const bb = b64(b)
  if (ab.length !== 127 || ab.length + bb.length !== layout.length) return null
  const blob = new Uint8Array(layout.length)
  blob.set(ab)
  blob.set(bb, ab.length)
  const kindByte = blob[layout.type]
  const kind: VestigeKind | undefined = kindByte === 0 ? 'single' : kindByte === 1 ? 'interval' : kindByte === 2 ? 'halving' : undefined
  if (!kind) return null
  const claimer = blob.slice(8, 40)
  const burn = eq(claimer, ZERO32)
  const initial = u64(blob, layout.initial)
  const released = u64(blob, layout.released)
  return {
    assetId: u64(blob, 0),
    owner: burn ? null : encodeAddress(claimer),
    amount: initial - released > 0n ? initial - released : 0n,
    unlockAt: burn ? null : u64(blob, layout.nextRelease),
    burn,
    kind,
    initial,
    released,
    timePerStep: u64(blob, layout.timePerStep),
  }
}
