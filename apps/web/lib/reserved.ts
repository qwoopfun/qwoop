import { reservedMatch } from '@qwoop/market'

/**
 * The official $QWOOP ASA, once it exists (NEXT_PUBLIC_QWOOP_TOKEN_ASSET, public by design): the one
 * token that may carry the QWOOP name without the "not the official" mark.
 */
const OFFICIAL: Readonly<Record<string, string>> = process.env.NEXT_PUBLIC_QWOOP_TOKEN_ASSET ? { QWOOP: process.env.NEXT_PUBLIC_QWOOP_TOKEN_ASSET } : {}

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
