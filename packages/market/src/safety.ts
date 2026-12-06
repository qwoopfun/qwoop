/**
 * Safety signals for a token on the Qwoop Terminal. They are facts read from the chain with a
 * threshold each, never a promise that a token is safe: the UI shows the numbers, not a verdict.
 *
 * v1 thresholds are a first heuristic, kept in one table so they can be tuned in one place.
 */

export type Level = 'ok' | 'caution' | 'warning'

export type SignalCode =
  /** Largest share of supply held by wallets funded from the same source. */
  | 'bundle'
  /** Share of supply held by the 10 largest free balances. */
  | 'top10'
  /** Share of supply held by the creator (free + locked). */
  | 'creator'
  /** Tokens the same creator launched in the last 24 hours. */
  | 'serialLauncher'

export interface Signal {
  readonly code: SignalCode
  /** Basis points of supply for shares, a count for serialLauncher. */
  readonly value: number
  readonly level: Level
}

export interface SafetyInput {
  readonly supply: bigint
  /** Free balances (HolderBook.snapshot()). */
  readonly balances: ReadonlyMap<string, bigint>
  readonly creator: string
  /**
   * The creator's tokens locked until graduation (HolderBook.creatorLocked): the first buy made at
   * launch on current factories, the creator's window share on older ones. Counted as the creator's.
   */
  readonly creatorLocked: bigint
  /** Who first funded each wallet with ALGO, when known (from the indexer). */
  readonly fundedBy: ReadonlyMap<string, string>
  /** Launches by the same creator in the last 24 hours, this one included. */
  readonly creatorLaunches24h: number
}

export interface SafetyReport {
  readonly signals: readonly Signal[]
  /** The worst level among the signals. */
  readonly level: Level
  /** 0–100, an integer: 100 minus 10 per caution and 25 per warning. */
  readonly score: number
  /** The group behind the bundle signal: the common funder and its wallets. */
  readonly bundle: { readonly funder: string; readonly wallets: readonly string[] } | null
}

/** [caution from, warning from]; shares in basis points of supply. */
export const THRESHOLDS: Record<SignalCode, readonly [number, number]> = {
  bundle: [500, 1_000],
  top10: [2_500, 4_000],
  creator: [500, 1_000],
  serialLauncher: [3, 10],
}

const RANK: Record<Level, number> = { ok: 0, caution: 1, warning: 2 }

function levelOf(code: SignalCode, value: number): Level {
  const [caution, warning] = THRESHOLDS[code]
  if (value >= warning) return 'warning'
  if (value >= caution) return 'caution'
  return 'ok'
}

/** floor(part * 10_000 / supply) as a number of basis points. */
function bps(part: bigint, supply: bigint): number {
  if (supply <= 0n) throw new RangeError('supply must be positive')
  return Number((part * 10_000n) / supply)
}

export function safetyReport(input: SafetyInput): SafetyReport {
  const { supply, balances, creator, creatorLocked, fundedBy } = input

  // bundle: group holders by funder; the creator's locked tokens count for the creator's group
  const groups = new Map<string, { total: bigint; wallets: string[] }>()
  const holdings = new Map(balances)
  if (creatorLocked > 0n) holdings.set(creator, (holdings.get(creator) ?? 0n) + creatorLocked)
  for (const [wallet, amount] of holdings) {
    const funder = fundedBy.get(wallet)
    if (funder === undefined) continue
    const g = groups.get(funder) ?? { total: 0n, wallets: [] }
    g.total += amount
    g.wallets.push(wallet)
    groups.set(funder, g)
  }
  let bundle: SafetyReport['bundle'] = null
  let bundleTotal = 0n
  for (const [funder, g] of groups) {
    // a single wallet is not a bundle
    if (g.wallets.length < 2) continue
    if (g.total > bundleTotal || (g.total === bundleTotal && bundle !== null && funder < bundle.funder)) {
      bundleTotal = g.total
      bundle = { funder, wallets: [...g.wallets].sort() }
    }
  }

  const top10 = [...balances.values()]
    .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1))
    .slice(0, 10)
    .reduce((s, v) => s + v, 0n)
  const creatorHolding = (balances.get(creator) ?? 0n) + creatorLocked

  const values: [SignalCode, number][] = [
    ['bundle', bps(bundleTotal, supply)],
    ['top10', bps(top10, supply)],
    ['creator', bps(creatorHolding, supply)],
    ['serialLauncher', input.creatorLaunches24h],
  ]
  const signals = values.map(([code, value]) => ({ code, value, level: levelOf(code, value) }))
  const level = signals.reduce<Level>((worst, s) => (RANK[s.level] > RANK[worst] ? s.level : worst), 'ok')
  const penalty = signals.reduce((sum, s) => sum + (s.level === 'warning' ? 25 : s.level === 'caution' ? 10 : 0), 0)
  return { signals, level, score: Math.max(0, 100 - penalty), bundle }
}
