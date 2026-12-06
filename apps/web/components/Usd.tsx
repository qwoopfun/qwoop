'use client'

import { fmtCompact, fmtUsdCompact } from '@/lib/format'
import { useAlgoUsd } from '@/lib/usd'

/**
 * An ALGO amount shown in dollars ($94.2K), with the ALGO figure on hover; in ALGO when the dollar
 * price is not known (yet). Market caps use it.
 */
export function UsdCompact({ algo, unit = true }: { algo: number; unit?: boolean }) {
  const usd = useAlgoUsd()
  if (usd === null) return <>{`${fmtCompact(algo)}${unit ? ' ALGO' : ''}`}</>
  return <span title={`${fmtCompact(algo)} ALGO`}>{fmtUsdCompact(algo * usd)}</span>
}

/** The unit a column of UsdCompact values is in: "$" once the price is known, else "ALGO". */
export function UsdUnit() {
  return <>{useAlgoUsd() === null ? 'ALGO' : '$'}</>
}
