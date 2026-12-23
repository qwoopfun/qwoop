/**
 * The risk report, schema 1: the JSON the library returns and the API serves. Frozen in M0; a
 * change that breaks a reader bumps `schemaVersion`, a change in how a fact is judged bumps
 * `methodologyVersion` and is written in registry/METHODOLOGY-CHANGELOG.md.
 *
 * Every quantity is a decimal string in JSON (an `Amount`) and a bigint in code: none ever passes
 * through `number`. Shares are basis points (0..10000) as integers.
 */

import { THRESHOLDS } from './thresholds.js'

export const SCHEMA_VERSION = 1 as const

/** A non-negative integer in base units, as a decimal string ("0", "1000000"). */
export type Amount = string
/** An Algorand address (58 characters, base32 with checksum). */
export type Address = string
/** A share in basis points, 0..10000. */
export type Bps = number

export type AssetState = 'active' | 'destroyed'

/**
 * What kind of asset it is, decided in this order:
 * - `lp_token`: its creator is a pool (from the database in the API; standalone, a Tinyman v2
 *   pool account with local state on validator 1002541853 whose pool_token_asset_id is this asset,
 *   or a Pact pool: an application created by the Pact factory 1072843805 or a Pact deployer, or
 *   listed in registry/pact-pools.json; Pact programs differ between pools, so never by hash);
 * - `nft_1of1`: total 1 and 0 decimals;
 * - `nft_edition`: total at most 10,000, 0 decimals and an NFT metadata standard (ARC-3, -19, -69);
 * - `fungible`: everything else.
 */
export type AssetKind = 'fungible' | 'nft_1of1' | 'nft_edition' | 'lp_token'

/** `ok`: the fact was read in full. `not_applicable`: it has no meaning here (an NFT has no pool to judge). `unavailable`: it could not be read; never means "no risk". */
export type FactStatus = 'ok' | 'not_applicable' | 'unavailable'

/** How much the fact asks of the reader. No verdicts: a level says what someone with a right can do, not that they will. */
export type FactLevel = 'info' | 'notice' | 'attention'

/** Where a fact can be checked: a transaction, an account, an application or an asset, at a round. */
export interface Evidence {
  kind: 'tx' | 'account' | 'application' | 'asset' | 'registry'
  /** A transaction ID, an address, an application or asset ID, or a registry file and key. */
  ref: string
  /** The round the evidence was read at, when it is chain state. */
  round?: string
  note?: string
}

export type FactCode =
  | 'clawback'
  | 'freeze'
  | 'defaultFrozen'
  | 'manager'
  | 'roleAccounts'
  | 'supply'
  | 'reserve'
  | 'top10'
  | 'creatorShare'
  | 'liquidity'
  | 'lpLock'
  | 'metadata'
  | 'age'
  | 'nameCollision'

export interface Fact<C extends FactCode = FactCode, V = unknown> {
  code: C
  status: FactStatus
  /** Absent when the status is not `ok`. */
  level?: FactLevel
  /** The fact's value; its shape is per code (below). Absent when the status is not `ok`. */
  value?: V
  evidence: Evidence[]
  /** True when the fact was read only in part (a page limit, a budget): it stays in cache 30 s. */
  degraded: boolean
}

/** The signer behind an account, as far as the chain shows it. Ed25519 cannot tell a Ledger from a hot wallet. */
export type SignerType = 'sig' | 'msig' | 'lsig' | 'falcon_lsig' | 'app' | 'unknown'

export interface AppVerification {
  appId: string
  /** `false` only when proven (registry hash, or a guard that dominates the entry); `true` only when confirmed; `null` unknown, shown with caution. Judged on UpdateApplication (4). */
  updatable: boolean | null
  /** Same, judged on DeleteApplication (5). */
  deletable: boolean | null
  /** sha256 of the approval program, hex. */
  programHash: string
  /** sha256 of the clear-state program, hex (ClearState can send inner transactions too). */
  clearProgramHash: string
  /** Can the application rekey its own account (an `itxn_field RekeyTo` in either program)? `null` when a program does not decode. */
  canRekey: boolean | null
  verifiedSource: 'exact' | 'match' | 'unverified' | 'unknown'
  sourceUrl?: string
}

export interface RoleAccount {
  role: 'manager' | 'reserve' | 'freeze' | 'clawback' | 'creator' | 'auth'
  address: Address
  /** The account that signs for it when it is rekeyed; never followed further than one step. */
  authAddr: Address | null
  signer: SignerType
  appVerification?: AppVerification
}

export interface SupplyValue {
  total: Amount
  decimals: number
  /** In a BurnVault or a burn LogicSig from the registry, with no clawback on the asset. */
  burnedPermanent: Amount
  /** Same places, but the asset has a clawback that can take it back. */
  burnedRevocable: Amount
  reserveBalance: Amount
  /** The reserve points at a pool or a locker of the asset: its balance is not taken out of circulation. */
  reserveInCirculation: boolean
  /** total - reserve (unless reserveInCirculation) - burnedPermanent, addresses deduplicated. DEX pools stay in it. */
  circulatingSupply: Amount
}

export interface Top10Value {
  /** Share of circulatingSupply held by the 10 largest wallets (pools, burns, reserve, curves and lockers left out of the numerator). */
  bps: Bps
  /** Tokens in lockers that do not publish their owner, as a share of circulatingSupply. */
  inLockersUnattributedBps: Bps
  /** When the second, lower threshold was not read: the share is an upper bound, at most this many bps above the truth. */
  maxErrorBps: Bps
  /**
   * Of `bps`, what the top 10 keep in immutable applications (update and delete proven impossible, no
   * RekeyTo in either program, no auth-addr). `null` when the holders were not checked: not needed for
   * the level, or not affordable (then the fact is degraded).
   */
  inImmutableApplicationsBps: Bps | null
  /**
   * The 10 largest with immutable applications left out, refilled from below. An application whose hash
   * is in the registry can take the level down to info; any other can lower it to notice at most.
   */
  withoutImmutableApplicationsBps: Bps | null
  holders: { address: Address; amount: Amount; bps: Bps; application?: { appId: string; updatable: boolean | null; deletable: boolean | null; canRekey: boolean | null; authAddr: Address | null; verified: boolean } }[]
}

export interface LpLockValue {
  pool: { protocol: 'tinyman_v2' | 'tinyman_v1_1' | 'pact' | 'pact_stableswap' | 'other'; address: Address; appId?: string }
  lpAssetId: string
  /** lpTotal - the pool's own LP balance. The shares below are of externalLP plus the LP sent into the pool above what it keeps (on Tinyman v2 burned for good; on Pact and Tinyman v1.1 unclassified) plus, on Tinyman v1.1, the issued LP the pool holds for users to redeem (unlocked). */
  externalLP: Amount
  /** The LP the pool keeps forever (1000 on Tinyman v2), plus any LP sent into the pool. */
  lockedInPool: Amount
  /** Shares of externalLP; they add up to exactly 10000. `unlocked` is the rest. */
  bps: {
    burnedPermanent: Bps
    burnedRevocable: Bps
    /** Held by a launch contract from the registry that can take out only what trading fees add to the pool (dex-factories.json, `lpRule`): the liquidity itself never leaves. */
    keptByContract: Bps
    timeLocked: Bps
    lockExpired: Bps
    stakedInFarm: Bps
    smartContractUnclassified: Bps
    unlocked: Bps
  }
  /** The nearest unlock of a time lock still running, ISO. */
  nextUnlockAt: string | null
  /** Who can withdraw the most LP at once (its own plus its expired locks, per owner), as a share; null when none was read or the holder list was cut. */
  largestWallet: { address: Address; bps: Bps } | null
  /** manager, freeze and clawback null, reserve null or the pool: how Tinyman v2 and Pact create every LP. */
  lpAssetRolesExpected: boolean
}

export interface RiskReport {
  schemaVersion: typeof SCHEMA_VERSION
  /** semver; see registry/METHODOLOGY-CHANGELOG.md. */
  methodologyVersion: string
  evaluatedAtRound: string
  evaluatedAt: string
  /** Canonical decimal string (parseAssetId). */
  assetId: string
  assetState: AssetState
  assetKind: AssetKind
  /** For an LP token, the pool its facts belong to. */
  parentPool?: { address: Address; protocol: string }
  facts: Fact[]
  roleAccounts: RoleAccount[]
  /** Separate from the facts: never part of the core judgement. */
  extensions: {
    /** Launchpad facts and booleans (at Qwoop: the founder checks), no personal data. */
    launchpad?: Record<string, unknown>
    verifiedSource?: Record<string, unknown>
  }
  /** Counted, not scored: how many facts carry each level. */
  counts: { attention: number; notice: number }
  /** Served from an older read (over budget); at most 24 h old. */
  stale?: boolean
  disclaimer: string
  methodologyUrl: string
}

/**
 * Which facts do not apply, by kind and state. A destroyed asset stops after level 1 (no further
 * calls); an asset with no pool has no LP to judge; a zero circulating supply has no top 10.
 */
/**
 * An edition with no pool circulating this little (base units) cannot keep its top 10 under the notice
 * line even at one unit per wallet: 10 / 40 is 25%. Above it, concentration is a real reading.
 */
export const EDITION_TOP10_MIN_CIRCULATING = (10n * 10_000n) / BigInt(THRESHOLDS.top10NoticeBps)

export function notApplicable(kind: AssetKind, opts: { destroyed: boolean; hasPool: boolean; circulatingZero: boolean; circulating?: bigint | null }): Set<FactCode> {
  const out = new Set<FactCode>()
  if (opts.destroyed) {
    for (const c of ['supply', 'reserve', 'top10', 'creatorShare', 'liquidity', 'lpLock', 'age'] as const) out.add(c)
    return out
  }
  if (kind === 'lp_token' || kind === 'nft_1of1') for (const c of ['liquidity', 'lpLock', 'top10'] as const) out.add(c)
  // the one unit of a 1/1 sits with its creator (often as reserve) until it is sold: that is neither
  // concentration nor a reserve held back
  if (kind === 'nft_1of1') for (const c of ['creatorShare', 'reserve'] as const) out.add(c)
  // an edition with no pool: no liquidity or LP to judge. Its top 10 only when so little circulates that
  // the share is high by arithmetic, not by risk (an edition traded on NFT markets, or a small token
  // that reads as an edition, can still be concentrated)
  if (kind === 'nft_edition' && !opts.hasPool) {
    for (const c of ['liquidity', 'lpLock'] as const) out.add(c)
    if (opts.circulating !== undefined && opts.circulating !== null && opts.circulating <= EDITION_TOP10_MIN_CIRCULATING) out.add('top10')
  }
  if (!opts.hasPool) out.add('lpLock')
  if (opts.circulatingZero) out.add('top10')
  return out
}
