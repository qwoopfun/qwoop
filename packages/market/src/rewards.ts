import { sha256, sha512_256 } from '@noble/hashes/sha2.js'
import { encodeAddress } from './abi.js'

/**
 * The traders' cashback (docs/RULES.md §6d), off chain: who gets what each week, and the Merkle tree
 * QwoopRewards checks claims against. Same hashing as the contract:
 *   leaf = sha256(0x00 || public key || uint64 total)
 *   node = sha256(0x01 || lower || higher), children ordered as 256-bit numbers
 * Totals are cumulative: an address's leaf carries everything it has earned so far, and a claim pays
 * the difference with what it already took.
 */

const BPS = 10_000n
/** A trader gets at most this share of the platform fee they paid (50%: 0.15% of their volume). */
export const CASHBACK_CAP_BPS = 5_000n
/** The fee sponsor pays a claim's network fee only from this much up (0.25 ALGO). */
export const SPONSORED_CLAIM_MIN = 250_000n

export interface EpochAllocation {
  /** New ALGO per address this week. */
  shares: Map<string, bigint>
  /** Sum of the shares. */
  allocated: bigint
  /** Over the traders' cap: goes to the buyback with the root. */
  toBuyback: bigint
}

/**
 * Splits a week's budget (the unallocated ALGO in QwoopRewards) over the platform fees each trader
 * paid on the curves that week, pro rata, each capped at CASHBACK_CAP_BPS of their fee. The cap is
 * proportional to the fee, like the share, so either nobody is capped or everybody is: then each
 * gets exactly the cap and the rest of the budget goes to the buyback. Rounding dust stays
 * unallocated for next week.
 */
export function allocateEpoch(budget: bigint, platformFeesPaid: ReadonlyMap<string, bigint>, capBps: bigint = CASHBACK_CAP_BPS): EpochAllocation {
  const shares = new Map<string, bigint>()
  let feeSum = 0n
  for (const fee of platformFeesPaid.values()) if (fee > 0n) feeSum += fee
  if (budget <= 0n || feeSum === 0n) return { shares, allocated: 0n, toBuyback: 0n }
  const capSum = (feeSum * capBps) / BPS
  const capped = budget >= capSum
  let allocated = 0n
  for (const [address, fee] of platformFeesPaid) {
    if (fee <= 0n) continue
    const share = capped ? (fee * capBps) / BPS : (budget * fee) / feeSum
    if (share > 0n) {
      shares.set(address, share)
      allocated += share
    }
  }
  return { shares, allocated, toBuyback: capped ? budget - allocated : 0n }
}

/** Adds a week's shares to the running totals (a new map; the old one is not touched). */
export function addShares(previous: ReadonlyMap<string, bigint>, shares: ReadonlyMap<string, bigint>): Map<string, bigint> {
  const next = new Map(previous)
  for (const [address, share] of shares) next.set(address, (next.get(address) ?? 0n) + share)
  return next
}

// ------------------------------------------------------------ Merkle tree

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** The 32-byte public key of an Algorand address; throws on a bad checksum. */
export function addressPublicKey(address: string): Uint8Array {
  if (address.length !== 58) throw new Error(`not an address: ${address}`)
  const out = new Uint8Array(36)
  let bits = 0
  let value = 0
  let i = 0
  for (const c of address) {
    const v = B32.indexOf(c)
    if (v < 0) throw new Error(`not an address: ${address}`)
    value = (value << 5) | v
    bits += 5
    if (bits >= 8) {
      bits -= 8
      if (i < 36) out[i++] = (value >> bits) & 0xff
    }
  }
  const pk = out.subarray(0, 32)
  const check = sha512_256(pk).subarray(28, 32)
  for (let k = 0; k < 4; k++) if (check[k] !== out[32 + k]) throw new Error(`bad address checksum: ${address}`)
  return new Uint8Array(pk)
}

function u64(v: bigint): Uint8Array {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, v)
  return b
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function less(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number)
  return false
}

export function rewardLeaf(address: string, total: bigint): Uint8Array {
  return sha256(concat(Uint8Array.of(0), addressPublicKey(address), u64(total)))
}

function parent(a: Uint8Array, b: Uint8Array): Uint8Array {
  return less(a, b) ? sha256(concat(Uint8Array.of(1), a, b)) : sha256(concat(Uint8Array.of(1), b, a))
}

export interface RewardTree {
  root: Uint8Array
  /** The sibling hashes from the leaf up, concatenated (what `claim` takes as `proof`). */
  proof(address: string): Uint8Array
  total(address: string): bigint | undefined
  /** Sum of every total in the tree (what the root allocates). */
  sum: bigint
}

/**
 * The tree over (address, cumulative total), leaves sorted by hash so anyone rebuilding it from the
 * same list gets the same root. An odd node at the end of a level goes up unchanged.
 */
export function buildRewardTree(totals: ReadonlyMap<string, bigint>): RewardTree {
  const entries = [...totals].filter(([, t]) => t > 0n).map(([address, total]) => ({ address, total, leaf: rewardLeaf(address, total) }))
  entries.sort((x, y) => (less(x.leaf, y.leaf) ? -1 : less(y.leaf, x.leaf) ? 1 : 0))
  const index = new Map(entries.map((e, i) => [e.address, i]))
  const levels: Uint8Array[][] = [entries.map((e) => e.leaf)]
  while ((levels[levels.length - 1] as Uint8Array[]).length > 1) {
    const level = levels[levels.length - 1] as Uint8Array[]
    const up: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) up.push(i + 1 < level.length ? parent(level[i] as Uint8Array, level[i + 1] as Uint8Array) : (level[i] as Uint8Array))
    levels.push(up)
  }
  const top = levels[levels.length - 1] as Uint8Array[]
  return {
    root: top.length > 0 ? (top[0] as Uint8Array) : new Uint8Array(32),
    sum: entries.reduce((n, e) => n + e.total, 0n),
    total: (address) => totals.get(address),
    proof(address) {
      let i = index.get(address)
      if (i === undefined) throw new Error(`not in the tree: ${address}`)
      const siblings: Uint8Array[] = []
      for (let l = 0; l < levels.length - 1; l++) {
        const level = levels[l] as Uint8Array[]
        const sib = i % 2 === 0 ? i + 1 : i - 1
        if (sib < level.length) siblings.push(level[sib] as Uint8Array)
        i = Math.floor(i / 2)
      }
      return concat(...siblings)
    },
  }
}

/** What the contract does with a proof: true when (address, total) is in the tree with this root. */
export function verifyRewardProof(root: Uint8Array, address: string, total: bigint, proof: Uint8Array): boolean {
  if (proof.length % 32 !== 0) return false
  let node = rewardLeaf(address, total)
  for (let i = 0; i < proof.length; i += 32) node = parent(node, proof.subarray(i, i + 32))
  return node.length === root.length && node.every((b, k) => b === root[k])
}

// ------------------------------------------------------------ the contract's state

/** QwoopRewards' constants (contract.algo.ts). */
export const REWARDS_CHALLENGE_SECONDS = 172_800n
export const REWARDS_STALE_SECONDS = 2_592_000n
/** Minimum balance of a claim box ('c' + 32-byte key, uint64 value): 2500 + 400 * 41. Paid out of the first claim. */
export const CLAIM_BOX_MBR = 18_900n
export const MAX_PROOF_NODES = 24

export interface RewardsGlobals {
  buyback: string
  poster: string
  guardian: string
  epoch: bigint
  liveRoot: Uint8Array
  liveTotal: bigint
  liveSince: bigint
  pendingRoot: Uint8Array
  pendingTotal: bigint
  /** 0 when nothing is waiting. */
  pendingAt: bigint
  claimedTotal: bigint
  toBuybackTotal: bigint
}

/** A global state entry as algod returns it (algosdk 3: key and bytes as Uint8Array). */
export interface GlobalStateEntry {
  key: Uint8Array | string
  value: { type?: number; bytes?: Uint8Array | string; uint?: bigint | number }
}

function bytesOf(v: Uint8Array | string | undefined): Uint8Array {
  if (v === undefined) return new Uint8Array()
  return typeof v === 'string' ? Uint8Array.from(atob(v), (c) => c.charCodeAt(0)) : v
}

/** QwoopRewards' global state, decoded. */
export function decodeRewardsGlobals(entries: readonly GlobalStateEntry[]): RewardsGlobals {
  const map = new Map<string, GlobalStateEntry['value']>()
  for (const e of entries) map.set(new TextDecoder().decode(bytesOf(e.key)), e.value)
  const uint = (k: string) => BigInt(map.get(k)?.uint ?? 0)
  const raw = (k: string) => bytesOf(map.get(k)?.bytes)
  const account = (k: string) => {
    const b = raw(k)
    return b.length === 32 ? encodeAddress(b) : ''
  }
  const hash = (k: string) => {
    const b = raw(k)
    return b.length === 32 ? b : new Uint8Array(32)
  }
  return {
    buyback: account('bb'),
    poster: account('ps'),
    guardian: account('gd'),
    epoch: uint('e'),
    liveRoot: hash('lr'),
    liveTotal: uint('lt'),
    liveSince: uint('ls'),
    pendingRoot: hash('pr'),
    pendingTotal: uint('pt'),
    pendingAt: uint('pa'),
    claimedTotal: uint('ct'),
    toBuybackTotal: uint('bt'),
  }
}

export interface EffectiveRoots {
  /** The root a claim is checked against right now. */
  live: { root: Uint8Array; total: bigint }
  /** A root still in its challenge time. */
  pending: { root: Uint8Array; total: bigint; liveAt: bigint } | null
}

/**
 * What claims see at `nowSeconds`: a waiting root whose challenge time is over counts as live,
 * because every claim (and every post) promotes it first.
 */
export function effectiveRoots(g: RewardsGlobals, nowSeconds: bigint): EffectiveRoots {
  if (g.pendingAt !== 0n) {
    const liveAt = g.pendingAt + REWARDS_CHALLENGE_SECONDS
    if (nowSeconds >= liveAt) return { live: { root: g.pendingRoot, total: g.pendingTotal }, pending: null }
    return { live: { root: g.liveRoot, total: g.liveTotal }, pending: { root: g.pendingRoot, total: g.pendingTotal, liveAt } }
  }
  return { live: { root: g.liveRoot, total: g.liveTotal }, pending: null }
}

/** The name of an address's claim box: 'c' + its public key. */
export function claimBoxName(address: string): Uint8Array {
  return concat(Uint8Array.of(0x63), addressPublicKey(address))
}

/** What a claim pays now: what is owed, minus the claim box's minimum balance on the first claim. */
export function claimPayout(total: bigint, claimed: bigint, firstClaim: boolean): bigint {
  const owed = total > claimed ? total - claimed : 0n
  const mbr = firstClaim ? CLAIM_BOX_MBR : 0n
  return owed > mbr ? owed - mbr : 0n
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

export function fromHex(s: string): Uint8Array {
  if (s.length % 2 !== 0 || /[^0-9a-f]/i.test(s)) throw new Error('not hex')
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}
