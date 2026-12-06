/**
 * Well-known Algorand tickers and names. Launching on Qwoop is permissionless, so anyone can launch
 * a token called "USDC" for a few ALGO: the contracts cannot and do not stop it. The site uses this
 * list to warn the creator and to mark such a token as "not the official X" wherever it shows.
 *
 * Matching is case-insensitive and also catches simple lookalikes: confusable characters (0/O,
 * 1/I/l, 5/S, $/S, Cyrillic and Greek letters that look Latin), separators ("U.S.D.C"), and one
 * extra leading or trailing "w", "g" or "x" ("wUSDC", "USDCx") when the rest is a listed ticker.
 * Invisible format characters never count, a right-to-left override is read in the order it shows
 * ("\u202EPOOWQ" shows as "QWOOP"), and a letter outside a-z that no table folds (Armenian, Cherokee,
 * Lisu, small capitals...) stands for any letter, so "QWՕՕP" still reads as QWOOP.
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

/** Lower case, trimmed, no leading "$", single spaces, no invisible format or control characters: how a ticker or name compares exactly. */
function plain(s: string): string {
  return s.replace(/[\p{Cf}\p{Cc}]/gu, '').trim().toLowerCase().replace(/^\$+/, '').replace(/\s+/g, ' ')
}

/** The bidirectional controls: marks, embeddings, overrides and isolates. They can make a string show in another order than it is stored. */
export const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/
const BIDI_ALL = new RegExp(BIDI.source, 'g')
const RTL_OPEN = new Set(['\u202B', '\u202E']) // RLE, RLO
const RTL_CLOSE = new Set(['\u202C', '\u2069']) // PDF, PDI

/**
 * Roughly the order a string shows in: each right-to-left embedding or override (RLE, RLO) is
 * reversed up to its PDF or PDI, or to the end, and then every bidi control is dropped. Enough to
 * read "\u202EPOOWQ" as "QWOOP"; not a full Unicode bidi algorithm.
 */
export function visualOrder(s: string): string {
  let out = ''
  let seg: string[] | null = null
  for (const ch of s) {
    if (seg === null) {
      if (RTL_OPEN.has(ch)) seg = []
      else out += ch
    } else if (RTL_CLOSE.has(ch)) {
      out += seg.reverse().join('')
      seg = null
    } else if (!RTL_OPEN.has(ch)) seg.push(ch)
  }
  if (seg !== null) out += seg.reverse().join('')
  return out.replace(BIDI_ALL, '')
}

/** A label from the chain, safe to show: no bidi controls, zero-width spaces, word joiners, BOMs or soft hyphens (the emoji joiners U+200C/U+200D stay). */
export function cleanLabel(s: string): string {
  return s.replace(BIDI_ALL, '').replace(/[\u200B\u2060\uFEFF\u00AD]/g, '')
}

function folded(s: string): string {
  const base = plain(s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
  let out = ''
  for (const ch of base) {
    const c = HOMOGLYPHS[ch] ?? ch
    out += CONFUSABLE[c] ?? c
  }
  // "vv" reads as "w" (Qvvoop); "rn" as "m" stays out on purpose (see the Tinyrnan test)
  return out.replace(/vv/g, 'w')
}

/** The lookalike form: accents dropped, homoglyphs and confusables folded, separators removed. */
export function skeleton(s: string): string {
  return folded(s).replace(/[^a-z0-9]/g, '')
}

/**
 * The skeleton, except that a letter or digit no table folds into a-z0-9 becomes "?" instead of
 * being dropped (punctuation and marks are still dropped): "QWՕՕP" gives "qw??p".
 */
export function wildcardSkeleton(s: string): string {
  let out = ''
  for (const ch of folded(s)) {
    if (/[a-z0-9]/.test(ch)) out += ch
    else if (/[\p{L}\p{N}]/u.test(ch)) out += '?'
  }
  return out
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
  const direct = basicMatch(u, n)
  if (direct) return direct
  // shown in another order than stored: "\u202EPOOWQ" shows as "QWOOP"
  if (BIDI.test(u) || BIDI.test(n)) {
    const shown = basicMatch(visualOrder(u), visualOrder(n))
    if (shown) return shown
  }
  // letters no table folds stand for any letter: "QWՕՕP", "QᏔOOP", "QWOOꓑ"
  for (const s of [u, visualOrder(u)]) {
    const hit = wildcardLookup(s, [SKEL_TICKERS, SKEL_NAMES])
    if (hit) return { ticker: hit, reason: 'ticker-lookalike' }
  }
  for (const s of [n, visualOrder(n)]) {
    const hit = wildcardLookup(s, [SKEL_NAMES])
    if (hit) return { ticker: hit, reason: 'name-lookalike' }
  }
  // "Qwoop Official", "Official QWOOP": any name that spells out Qwoop
  if (skeleton(n).includes('qwoop') || skeleton(visualOrder(n)).includes('qwoop')) return { ticker: 'QWOOP', reason: 'name-lookalike' }
  return null
}

/**
 * A listed key the wildcard skeleton fits: the same length, every position equal or "?", and at
 * least 2 letters that are written out and agree. The first hit in list order wins.
 */
function wildcardLookup(s: string, maps: readonly Map<string, string>[]): string | null {
  const w = wildcardSkeleton(s)
  if (!w.includes('?')) return null
  for (const m of maps) {
    for (const [key, ticker] of m) {
      if (key.length !== w.length) continue
      let literal = 0
      let fits = true
      for (let i = 0; i < key.length; i++) {
        if (w[i] === '?') continue
        if (w[i] !== key[i]) {
          fits = false
          break
        }
        literal++
      }
      if (fits && literal >= 2) return ticker
    }
  }
  return null
}

/** The four plain checks: exact ticker, exact name, lookalike ticker, lookalike name. */
function basicMatch(u: string, n: string): ReservedMatch | null {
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
