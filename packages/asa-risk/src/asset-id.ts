/** The largest uint64: no asset, application or amount on Algorand is above it. */
export const UINT64_MAX = (1n << 64n) - 1n

const CANONICAL = /^[1-9][0-9]{0,19}$/

/**
 * An asset ID as the scanner accepts it: decimal digits, no sign, no leading zero, no spaces, at
 * most 2^64 - 1. The canonical string is the only key the cache and the single-flight see, so
 * "031566704", "+31566704" and " 31566704" are refused rather than mapped onto the same token.
 * Returns null for anything else (the API answers 400 without touching the chain).
 */
export function parseAssetId(raw: string): { id: bigint; canonical: string } | null {
  if (!CANONICAL.test(raw)) return null
  const id = BigInt(raw)
  if (id > UINT64_MAX) return null
  return { id, canonical: raw }
}
