/**
 * The public nodes and genesis hashes, without algosdk: lib/locker.ts and the sign-in read them on
 * pages that must not load the SDK (lib/chain.ts re-exports them).
 *
 * Reads straight from a public algod node, not from the Qwoop API: the browser uses these numbers to
 * check the minimum output of a trade the API built, so they must not come from the same place as the
 * group they check. Nodely's free endpoints need no token (and are in the CSP's connect-src).
 */
export const ALGOD: Readonly<Record<string, string>> = {
  mainnet: 'https://mainnet-api.4160.nodely.dev',
  testnet: 'https://testnet-api.4160.nodely.dev',
}

/** The genesis hash of each public network: a group for another network is refused before signing. */
export const GENESIS: Readonly<Record<string, string>> = {
  mainnet: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
  testnet: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
}

/** The node answered that there is no such thing (404), as algosdk throws it; any other failure says nothing. */
export function notFound(e: unknown): boolean {
  const x = e as { status?: unknown; response?: { status?: unknown } } | null
  return x?.status === 404 || x?.response?.status === 404
}
