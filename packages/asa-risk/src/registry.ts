/**
 * The registry (registry/*.json), read once from the package. Each file is data added by PR with
 * on-chain evidence; the code never trusts a field it does not check at run time where it can.
 */
import { readFileSync } from 'node:fs'

function load<T>(file: string): T {
  return JSON.parse(readFileSync(new URL(`../registry/${file}`, import.meta.url), 'utf8')) as T
}

export interface KnownAsset {
  assetId: string
  name: string
  unitName: string
}

export interface BurnVaultEntry {
  id: string
  kind: 'application' | 'logicsig'
  name: string
  appId?: string
  address?: string
  approvalSha256?: string
  clearSha256?: string
}

export interface TokenFactoryEntry {
  id: string
  name: string
  appId: string
  approvalSha256: string
  clearSha256: string
  /** Set when the factory keeps its tokens' LP and its program can take out only what trading fees add: the rule in words. */
  lpRule?: string
}

export interface LockerEntry {
  id: string
  name: string
  appId: string | null
  approvalSha256?: string | null
  clearSha256: string
  programs?: { approvalSha256: string }[]
  custody: 'application_account' | 'logicsig_escrow_per_lock'
  ownerPublished: boolean
}

export interface KnownIssuer {
  address: string
  name: string
  role?: string
  evidence?: string
}

export interface FarmEntry {
  id: string
  name: string
  appId?: string
  address?: string
}

/** An application account nobody can change (see registry/application-accounts.json). */
export interface ApplicationAccountEntry {
  appId: string
  address: string
  approvalSha256: string
  clearSha256: string
  checkedAtRound: string
}

export interface PactPools {
  factories: { appId: string; address: string }[]
  deployers: { address: string }[]
  columns: string[]
  pools: [string, string, string, string, string, string, number][]
}

let cache: Registry | null = null

export interface Registry {
  knownAssets: KnownAsset[]
  burnVaults: BurnVaultEntry[]
  tokenFactories: TokenFactoryEntry[]
  lockers: LockerEntry[]
  issuers: KnownIssuer[]
  farms: FarmEntry[]
  /** Immutable application accounts by address: the top 10 check reads nothing for them. */
  applicationAccounts: Map<string, ApplicationAccountEntry>
  tinymanValidator: bigint
  tinymanLockedPoolTokens: bigint
  /** Tinyman v1.1 (retired, pools still live): its pools are derived like v2's, from another LogicSig. */
  tinymanV11Validator: bigint
  /** The LP a v1.1 pool keeps forever: its validator writes them into the pool's own 'o' + LP id on the first mint. */
  tinymanV11LockedPoolTokens: bigint
}

export function registry(): Registry {
  if (cache) return cache
  const dex = load<{ tokenFactories: TokenFactoryEntry[]; poolValidators: { id: string; appId: string; lockedPoolTokens: string }[] }>('dex-factories.json')
  const tinyman = dex.poolValidators.find((v) => v.id === 'tinyman-v2')
  if (!tinyman) throw new Error('registry: the Tinyman v2 validator is missing')
  const v11 = dex.poolValidators.find((v) => v.id === 'tinyman-v1.1')
  if (!v11) throw new Error('registry: the Tinyman v1.1 validator is missing')
  cache = {
    knownAssets: load<{ assets: KnownAsset[] }>('known-assets.json').assets,
    burnVaults: load<{ vaults: BurnVaultEntry[] }>('burn-vaults.json').vaults,
    tokenFactories: dex.tokenFactories,
    lockers: load<{ lockers: LockerEntry[] }>('lp-lockers.json').lockers,
    issuers: load<{ issuers: KnownIssuer[] }>('known-issuers.json').issuers,
    farms: load<{ farms: FarmEntry[] }>('lp-farms.json').farms,
    applicationAccounts: new Map(load<{ applications: ApplicationAccountEntry[] }>('application-accounts.json').applications.map((a) => [a.address, a])),
    tinymanValidator: BigInt(tinyman.appId),
    tinymanLockedPoolTokens: BigInt(tinyman.lockedPoolTokens),
    tinymanV11Validator: BigInt(v11.appId),
    tinymanV11LockedPoolTokens: BigInt(v11.lockedPoolTokens),
  }
  return cache
}

let pact: PactPools | null = null
/** The Pact pools list (547 KB): loaded only when an asset needs it. */
export function pactPools(): PactPools {
  pact ??= load<PactPools>('pact-pools.json')
  return pact
}
