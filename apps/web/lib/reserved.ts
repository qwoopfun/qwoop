import { MAINNET_MAJORS, reservedMatch } from '@qwoop/market'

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
 * The well-known ticker a token's ticker or name collides with, or null. Launching is permissionless,
 * so the site cannot stop a "USDC" launch: it marks it instead.
 */
export function notOfficial(ticker: string, name: string, asset?: string | null, official: Readonly<Record<string, string>> = OFFICIAL): string | null {
  const m = reservedMatch(ticker, name)
  if (!m) return null
  if (asset && official[m.ticker] === asset) return null
  return m.ticker
}
