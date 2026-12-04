/**
 * Prices are stored as numeric decimal strings: ALGO per whole token. On the curve both sides have
 * 6 decimals, so microAlgo per base unit is the same number as ALGO per token.
 */

export const PRICE_SCALE = 18

/** num / den as a decimal string with PRICE_SCALE digits after the point, rounded half up. */
export function priceDecimal(num: bigint, den: bigint, scale: number = PRICE_SCALE): string {
  if (den <= 0n || num < 0n) throw new Error('price needs num >= 0 and den > 0')
  const f = 10n ** BigInt(scale)
  const scaled = (num * f * 2n + den) / (2n * den)
  const int = scaled / f
  const frac = (scaled % f).toString().padStart(scale, '0').replace(/0+$/, '')
  return frac.length > 0 ? `${int}.${frac}` : `${int}`
}
