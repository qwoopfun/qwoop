'use client'

import { fmtAlgo, fmtCompact, fmtPrice, fmtUsd, fmtUsdCompact } from '@/lib/format'
import { useAlgoUsd } from '@/lib/usd'
import { useValueUnit } from '@/lib/valueUnit'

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

/**
 * A holding's worth in the unit the user picked (lib/valueUnit.ts): ALGO, or dollars once the price is
 * known, with the other figure on hover. `signed` adds a + to gains (profit figures).
 */
export function Worth({ algo, signed = false, compact = false }: { algo: number; signed?: boolean; compact?: boolean }) {
  const usd = useAlgoUsd()
  const [unit] = useValueUnit()
  const sign = signed && algo > 0 ? '+' : algo < 0 ? '-' : ''
  const a = Math.abs(algo)
  const algoText = `${sign}${compact && a >= 10_000 ? fmtCompact(a) : fmtAlgo(a)} ALGO`
  if (usd === null) return <>{algoText}</>
  const usdText = `${sign}${compact && a * usd >= 10_000 ? fmtUsdCompact(a * usd) : fmtUsd(a * usd)}`
  return unit === 'usd' ? <span title={algoText}>{usdText}</span> : <span title={usdText}>{algoText}</span>
}

/** A price in ALGO per token, in the unit the user picked (dollars once known), the other on hover. */
export function PriceIn({ algo }: { algo: number }) {
  const usd = useAlgoUsd()
  const [unit] = useValueUnit()
  if (usd === null || unit === 'algo') return <span title={usd === null ? undefined : fmtUsd(algo * usd)}>{fmtPrice(algo)}</span>
  return <span title={`${fmtPrice(algo)} ALGO`}>{fmtUsd(algo * usd)}</span>
}

/** The unit name for a column of PriceIn or Worth figures: "$" or "ALGO". */
export function UnitName() {
  const usd = useAlgoUsd()
  const [unit] = useValueUnit()
  return <>{usd !== null && unit === 'usd' ? '$' : 'ALGO'}</>
}

/** The ALGO / $ switch for Worth figures: one choice for the whole site, kept in the browser. */
export function UnitSwitch() {
  const usd = useAlgoUsd()
  const [unit, toggle] = useValueUnit()
  if (usd === null) return null
  return (
    <button type="button" className="unit-switch" onClick={toggle} title="Switch between ALGO and dollars">
      <span className={unit === 'algo' ? 'on' : ''}>ALGO</span>
      <span className={unit === 'usd' ? 'on' : ''}>$</span>
      <span className="sr-only">: show values in {unit === 'usd' ? 'ALGO' : 'dollars'}</span>
    </button>
  )
}
