import { type Positions, micro } from './api'

type Held = Positions['positions'][number]

/** A position worth less than this many ALGO is dust: the /me table can hide it (D7). */
export const DUST_ALGO = 1

export const heldOf = (p: Held): number => micro(p.inApp) + micro(p.wallet) + micro(p.locked)
export const worthOf = (p: Held): number => {
  const v = heldOf(p) * Number(p.price)
  // a price the API could not give is no value, not NaN poisoning the total
  return Number.isFinite(v) ? v : 0
}
export const isDust = (p: Held): boolean => worthOf(p) < DUST_ALGO

/** The table's totals: what everything is worth and the profit where the cost is known, in ALGO. */
export function totalsOf(list: readonly Held[]): { worth: number; profit: number; priced: number } {
  let worth = 0
  let profit = 0
  let priced = 0
  for (const p of list) {
    worth += worthOf(p)
    if (p.pnl && p.pnl.profit !== null) {
      profit += micro(p.pnl.profit)
      priced++
    }
  }
  return { worth, profit, priced }
}

/** A plain number, the only thing that may start with a minus sign. */
const NUMBER = /^-?\d+(?:\.\d+)?$/

/**
 * One CSV field. Quoted when it holds a comma, a quote or a line break, quotes doubled (RFC 4180). A text that
 * a spreadsheet could run as a formula gets a leading apostrophe: one starting with = + - @, a tab or a carriage
 * return, also after spaces or control characters (OWASP CSV injection). Token names are anyone's on Algorand.
 */
export const csvCell = (v: string | number): string => {
  const s = String(v)
  const risky = !NUMBER.test(s) && /^(?:[\t\r]|[\s\u0000-\u001f]*[=+\-@])/.test(s)
  const safe = risky ? `'${s}` : s
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

const num = (v: number, dp = 6) => (Number.isFinite(v) ? Number(v.toFixed(dp)).toString() : '')

/** The positions as CSV: one row each, amounts in whole tokens and ALGO, the price the API last indexed. */
export function positionsCsv(list: readonly Held[], at = new Date()): string {
  const head = ['token', 'ticker', 'asset_id', 'holding', 'on_curve', 'in_wallet', 'locked', 'price_algo', 'value_algo', 'pnl_algo', 'pnl_pct', 'as_of_utc']
  const rows = list.map((p) => [
    p.name,
    p.ticker,
    p.assetId,
    num(heldOf(p)),
    num(micro(p.inApp)),
    num(micro(p.wallet)),
    num(micro(p.locked)),
    p.price,
    num(worthOf(p)),
    p.pnl && p.pnl.profit !== null ? num(micro(p.pnl.profit)) : '',
    p.pnl && p.pnl.profitBps !== null ? num(p.pnl.profitBps / 100, 2) : '',
    at.toISOString(),
  ])
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}
