/**
 * Well-known Algorand tickers and names. Launching on Qwoop is permissionless, so anyone can launch
 * a token called "USDC" for a few ALGO: the contracts cannot and do not stop it. The site uses this
 * list to warn the creator and to mark such a token as "not the official X" wherever it shows.
 *
 * Matching is case-insensitive and also catches simple lookalikes: confusable characters (0/O,
 * 1/I/l, 5/S, $/S, Cyrillic and Greek letters that look Latin), separators ("U.S.D.C"), and one
 * extra leading or trailing "w", "g" or "x" ("wUSDC", "USDCx") when the rest is a listed ticker.
 */

export interface ReservedEntry {
  /** The official ticker, as it is usually written. */
  readonly ticker: string
  /**
   * Names that point to it. The ticker is not matched as a name on its own: a token simply named
   * "Tiny" or "Vest" is not a lookalike, so a name is listed here only when it is distinctive.
   */
  readonly names: readonly string[]
}

export const RESERVED: readonly ReservedEntry[] = [
  { ticker: 'ALGO', names: ['Algorand', 'ALGO', 'Algo Coin'] },
  { ticker: 'USDC', names: ['USD Coin', 'USDC'] },
  { ticker: 'USDT', names: ['Tether', 'Tether USD', 'USDT'] },
  { ticker: 'BTC', names: ['Bitcoin', 'BTC'] },
  { ticker: 'ETH', names: ['Ethereum', 'Ether', 'ETH'] },
  { ticker: 'goBTC', names: ['goBTC', 'Algomint BTC'] },
  { ticker: 'goETH', names: ['goETH', 'Algomint ETH'] },
  { ticker: 'gALGO', names: ['gALGO', 'Governance ALGO'] },
  { ticker: 'xALGO', names: ['xALGO', 'Folks Liquid ALGO'] },
  { ticker: 'tALGO', names: ['tALGO', 'Tinyman Liquid ALGO'] },
  { ticker: 'mALGO', names: ['mALGO', 'Messina ALGO'] },
  { ticker: 'COOP', names: ['Coop Coin', 'CoopCoin'] },
  { ticker: 'VEST', names: ['Vestige'] },
  { ticker: 'TINY', names: ['Tinyman'] },
  { ticker: 'PACT', names: ['Pact Finance', 'PactFi'] },
  { ticker: 'FOLKS', names: ['Folks Finance'] },
  { ticker: 'OPUL', names: ['Opulous', 'OPUL'] },
  { ticker: 'DEFLY', names: ['Defly', 'Defly Wallet'] },
  { ticker: 'PERA', names: ['Pera', 'Pera Wallet'] },
  { ticker: 'AKTA', names: ['Akita Inu', 'AKTA'] },
  { ticker: 'BALLSACK', names: ['Ballsack'] },
  { ticker: 'ORA', names: ['Orange'] },
  { ticker: 'GORA', names: ['Goracle'] },
  { ticker: 'NIKO', names: ['Niko'] },
  { ticker: 'HAY', names: ['Haystack'] },
  { ticker: 'ALPHA', names: ['Alpha Arcade'] },
  { ticker: 'QWOOP', names: ['Qwoop', 'QWOOP'] },
]

/** How a token matched: its ticker or name is a listed one, exactly (any case) or as a lookalike. */
export type ReservedReason = 'ticker' | 'ticker-lookalike' | 'name' | 'name-lookalike'

export interface ReservedMatch {
  /** The official ticker it collides with, e.g. "USDC". */
  readonly ticker: string
  readonly reason: ReservedReason
}

// Cyrillic and Greek letters that render like Latin ones (lower case; upper case is lowered first)
const HOMOGLYPHS: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
}
// characters that read as letters: digits and symbols people swap in
const CONFUSABLE: Record<string, string> = { '0': 'o', '1': 'i', l: 'i', '|': 'i', '!': 'i', '5': 's', $: 's' }

/** Lower case, trimmed, no leading "$", single spaces: how a ticker or name compares exactly. */
function plain(s: string): string {
  return s.trim().toLowerCase().replace(/^\$+/, '').replace(/\s+/g, ' ')
}

/** The lookalike form: accents dropped, homoglyphs and confusables folded, separators removed. */
export function skeleton(s: string): string {
  const base = plain(s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
  let out = ''
  for (const ch of base) {
    const c = HOMOGLYPHS[ch] ?? ch
    out += CONFUSABLE[c] ?? c
  }
  return out.replace(/[^a-z0-9]/g, '')
}

const EXACT_TICKERS = new Map(RESERVED.map((e) => [plain(e.ticker), e.ticker]))
const EXACT_NAMES = new Map(RESERVED.flatMap((e) => e.names.map((n) => [plain(n), e.ticker] as const)))
const SKEL_TICKERS = new Map(RESERVED.map((e) => [skeleton(e.ticker), e.ticker]))
const SKEL_NAMES = new Map(RESERVED.flatMap((e) => e.names.map((n) => [skeleton(n), e.ticker] as const)))

/** The skeleton, then the skeleton with one leading or trailing w/g/x removed (wUSDC, USDCx, gUSDT). */
function variants(s: string): string[] {
  const k = skeleton(s)
  const out = [k]
  if (k.length > 3 && /^[wgx]/.test(k)) out.push(k.slice(1))
  if (k.length > 3 && /[wgx]$/.test(k)) out.push(k.slice(0, -1))
  return out
}

function lookup(s: string, maps: readonly Map<string, string>[]): string | null {
  for (const v of variants(s)) {
    if (v.length === 0) continue
    for (const m of maps) {
      const hit = m.get(v)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Whether a token's unit name (ticker) or name collides with a well-known Algorand token. Exact
 * matches win over lookalikes, and the ticker is checked before the name. Null when it is clear.
 */
export function reservedMatch(unitName: string | null | undefined, name: string | null | undefined): ReservedMatch | null {
  const u = unitName ?? ''
  const n = name ?? ''
  if (u.trim()) {
    const hit = EXACT_TICKERS.get(plain(u)) ?? EXACT_NAMES.get(plain(u))
    if (hit) return { ticker: hit, reason: 'ticker' }
  }
  if (n.trim()) {
    const hit = EXACT_NAMES.get(plain(n))
    if (hit) return { ticker: hit, reason: 'name' }
  }
  if (u.trim()) {
    const hit = lookup(u, [SKEL_TICKERS, SKEL_NAMES])
    if (hit) return { ticker: hit, reason: 'ticker-lookalike' }
  }
  if (n.trim()) {
    const hit = lookup(n, [SKEL_NAMES])
    if (hit) return { ticker: hit, reason: 'name-lookalike' }
  }
  return null
}
