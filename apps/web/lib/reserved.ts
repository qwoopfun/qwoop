import { MAINNET_MAJORS, reservedMatch } from '@qwoop/market'
import { isValidAddress } from 'algosdk'
import { KNOWN_APPS } from './guard'

/** Circle's USDC on testnet: the one well-known token the testnet rehearsal trades. */
const TESTNET_USDC = '10458941'

/**
 * The assets that may carry a well-known ticker without the "not the official" mark, by that ticker,
 * on one network: on mainnet the majors read back from algod (USDC, goBTC, xALGO...), on testnet
 * Circle's USDC, and everywhere the official $QWOOP ASA once it exists (NEXT_PUBLIC_QWOOP_TOKEN_ASSET,
 * public by design). Ids differ between networks, so each network has its own list.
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
  if (qwoopAsset) out.QWOOP = qwoopAsset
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

/** The launch was made by the team account on one of our factories (both known and exactly equal). */
export function isTeamLaunch(origin: LaunchOrigin, team: TeamLaunch = TEAM): boolean {
  if (team.address === null || origin.creator !== team.address) return false
  return origin.factoryAppId != null && team.factories.includes(origin.factoryAppId)
}
