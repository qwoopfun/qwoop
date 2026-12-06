import { MAINNET_MAJORS, reservedMatch } from '@qwoop/market'
import { isValidAddress } from 'algosdk'
import type { MarketToken } from './api'
import { KNOWN_APPS } from './guard'
import { tokenLabel } from './market'

/** Circle's USDC on testnet: the one well-known token the testnet rehearsal trades. */
const TESTNET_USDC = '10458941'

/**
 * The assets that may carry a well-known ticker without the "not the official" mark, by that ticker,
 * on one network: on mainnet the majors read back from algod (USDC, goBTC, xALGO...), on testnet
 * Circle's USDC, and everywhere the official $QWOOP ASA once it exists (NEXT_PUBLIC_QWOOP_TOKEN_ASSET,
 * public by design). Ids differ between networks, so each network has its own list. The $QWOOP id is
 * trimmed (a space or newline pasted with it must not mark the real token) and ignored unless it is
 * an asset id.
 */
export function officialFor(network: string, qwoopAsset?: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  if (network === 'mainnet') {
    for (const [id, unit] of MAINNET_MAJORS) {
      const m = reservedMatch(unit, unit)
      if (m && m.reason === 'ticker' && !(m.ticker in out)) out[m.ticker] = id.toString()
    }
  }
  if (network === 'testnet') out.USDC = TESTNET_USDC
  const a = qwoopAsset?.trim()
  if (a && /^\d{1,20}$/.test(a)) out.QWOOP = a
  return out
}

const OFFICIAL = officialFor(process.env.NEXT_PUBLIC_QWOOP_NETWORK ?? 'testnet', process.env.NEXT_PUBLIC_QWOOP_TOKEN_ASSET)

/**
 * The account that launches $QWOOP and the factories it may launch on. The $QWOOP ASA is created by
 * its own launch, so its id (NEXT_PUBLIC_QWOOP_TOKEN_ASSET) can only reach the site in a rebuild after
 * the Window has closed. Until then the launch is told apart from the copies by who launched it: the
 * factory records the caller of launch() as the creator, so only the team's key can make a launch whose
 * creator is the team address. `address` is null when unset or not a well-formed Algorand address.
 */
export interface TeamLaunch {
  readonly address: string | null
  /** Our QwoopFactory app ids, decimal strings. */
  readonly factories: readonly string[]
}

/** The team account (NEXT_PUBLIC_QWOOP_TEAM_ADDRESS, public by design) and our factory ids. */
export function teamFor(address: string | undefined, factories: readonly bigint[]): TeamLaunch {
  const a = address?.trim()
  return { address: a !== undefined && /^[A-Z2-7]{58}$/.test(a) && isValidAddress(a) ? a : null, factories: factories.map((f) => f.toString()) }
}

// literal name: Next.js inlines only process.env.NEXT_PUBLIC_* written out in full
const TEAM = teamFor(process.env.NEXT_PUBLIC_QWOOP_TEAM_ADDRESS, KNOWN_APPS.factories)

/** Who made a launch and on which factory, as the API reports them (absent where the data has none). */
export interface LaunchOrigin {
  readonly creator?: string | null | undefined
  readonly factoryAppId?: string | null | undefined
}

/**
 * The well-known ticker a token's ticker or name collides with, or null. Launching is permissionless,
 * so the site cannot stop a "USDC" launch: it marks it instead. Not marked: the official asset of that
 * ticker, and, while the $QWOOP ASA id is not set yet, a launch with the exact ticker QWOOP made by the
 * team account on one of our factories (a name-only match or a lookalike such as QW00P stays marked).
 */
export function notOfficial(
  ticker: string,
  name: string,
  asset?: string | null,
  official: Readonly<Record<string, string>> = OFFICIAL,
  origin: LaunchOrigin = {},
  team: TeamLaunch = TEAM,
): string | null {
  const m = reservedMatch(ticker, name)
  if (!m) return null
  if (asset && official[m.ticker] === asset) return null
  if (m.ticker === 'QWOOP' && m.reason === 'ticker' && official.QWOOP === undefined && isTeamLaunch(origin, team)) return null
  return m.ticker
}

/**
 * The real $QWOOP, so the site can say so instead of only leaving the warning out: the asset
 * NEXT_PUBLIC_QWOOP_TOKEN_ASSET names once it is set; until then, the team's own launch with the
 * exact ticker QWOOP (the same launch notOfficial leaves unmarked).
 */
export function isOfficialQwoop(
  ticker: string,
  name: string,
  asset?: string | null,
  official: Readonly<Record<string, string>> = OFFICIAL,
  origin: LaunchOrigin = {},
  team: TeamLaunch = TEAM,
): boolean {
  if (official.QWOOP !== undefined) return asset != null && asset === official.QWOOP
  const m = reservedMatch(ticker, name)
  return m !== null && m.ticker === 'QWOOP' && m.reason === 'ticker' && isTeamLaunch(origin, team)
}

/**
 * A /market row's "not the official X", or null. Tinyman's verified list vouches for a token, so a
 * verified one is never marked. No launch origin here: a Terminal token's creator is the ASA's
 * (for a Qwoop launch, the factory app), and the real $QWOOP has a pool only after it graduates,
 * by when its ASA id is set.
 */
export function marketNotOfficial(t: Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'verified'>, official: Readonly<Record<string, string>> = OFFICIAL): string | null {
  if (t.verified) return null
  return notOfficial(tokenLabel(t), t.name ?? '', t.assetId, official)
}

/** Whether this build knows the $QWOOP ASA id (NEXT_PUBLIC_QWOOP_TOKEN_ASSET). */
export function qwoopAssetKnown(official: Readonly<Record<string, string>> = OFFICIAL): boolean {
  return official.QWOOP !== undefined
}

/**
 * Whether a Window deposit must be refused as a copy of $QWOOP: while the $QWOOP ASA id is not set,
 * a launch whose ticker reads as QWOOP (exactly or as a lookalike) takes deposits only when the team
 * made it on one of our factories. The ticker, name and creator come from the chain, not the API.
 */
export function qwoopDepositRefused(
  unitName: string,
  name: string,
  origin: LaunchOrigin,
  official: Readonly<Record<string, string>> = OFFICIAL,
  team: TeamLaunch = TEAM,
): boolean {
  if (official.QWOOP !== undefined) return false
  const m = reservedMatch(unitName, name)
  if (m === null || m.ticker !== 'QWOOP' || (m.reason !== 'ticker' && m.reason !== 'ticker-lookalike')) return false
  return !isTeamLaunch(origin, team)
}

/** The launch was made by the team account on one of our factories (both known and exactly equal). */
export function isTeamLaunch(origin: LaunchOrigin, team: TeamLaunch = TEAM): boolean {
  if (team.address === null || origin.creator !== team.address) return false
  return origin.factoryAppId != null && team.factories.includes(origin.factoryAppId)
}
