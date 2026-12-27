/**
 * What the safety checks say about a launch, in words (27 Dec). The API's score starts at 100 and only goes
 * down, so a token nobody holds read "SAFE 100/100": 61 of the first 64 launches did. The site now says how
 * many checks raised a flag, and that there is too little to check while a token has only a few holders.
 */
import type { TokenView } from './view'

/** Under this many holders the top 10 are all of them, so the holder checks have nothing to compare. */
export const MIN_HOLDERS = 10

export interface Checks {
  /** 'unread': the API sent no reading. A flag always wins over 'few': a creator's tenth launch today counts with two holders too. */
  readonly state: 'unread' | 'flagged' | 'few' | 'clear'
  /** Checks over their threshold. */
  readonly flagged: number
  /** Checks made; null where a list carries the score alone. */
  readonly of: number | null
  /** Amber or red for a flag, by the worst one. Nothing here is ever painted as good news. */
  readonly tone: 'caution' | 'warning' | 'none'
}

/** How many checks a score lost points to: 10 for each caution, 25 for each warning, four checks at most. Null when it cannot be one. */
export function flagsOfScore(score: number): number | null {
  const lost = 100 - score
  for (let warnings = 0; warnings <= 4; warnings++) {
    const rest = lost - warnings * 25
    if (rest >= 0 && rest % 10 === 0 && warnings + rest / 10 <= 4) return warnings + rest / 10
  }
  return null
}

const UNREAD: Checks = { state: 'unread', flagged: 0, of: null, tone: 'none' }

export function checksOf(safety: Pick<TokenView['safety'], 'score' | 'level' | 'signals'>, holders: number): Checks {
  const { signals } = safety
  // no readings and a score of 0 is the view's stand-in for "the API sent none" (lib/live.ts)
  if (signals.length === 0 && safety.score === 0) return UNREAD
  const of = signals.length > 0 ? signals.length : null
  const flagged = of === null ? flagsOfScore(safety.score) : signals.filter((s) => s.level !== 'ok').length
  if (flagged === null) return UNREAD
  if (flagged > 0) return { state: 'flagged', flagged, of, tone: safety.level === 'warning' ? 'warning' : 'caution' }
  return { state: holders < MIN_HOLDERS ? 'few' : 'clear', flagged: 0, of, tone: 'none' }
}

/** The token header's badge. */
export function checksBadge(c: Checks): string {
  if (c.state === 'unread') return 'NOT CHECKED'
  if (c.state === 'few') return 'TOO FEW HOLDERS'
  return c.of === null ? checksShort(c).toUpperCase() : `${c.flagged} OF ${c.of} FLAGGED`
}

/** The same in a list's row. */
export function checksShort(c: Checks): string {
  if (c.state === 'unread') return 'not checked'
  if (c.state === 'few') return 'few holders'
  return `${c.flagged} ${c.flagged === 1 ? 'flag' : 'flags'}`
}

/** One or two sentences under the badge: what it means and what it leaves out. */
export function checksText(c: Checks): string {
  const limits = 'The checks do not see wallets that belong to one person, or the risk that the price falls.'
  if (c.state === 'unread') return 'The readings for this token are not available right now.'
  if (c.state === 'few') return `Fewer than ${MIN_HOLDERS} wallets hold this token, so the holder checks say little about it. ${limits}`
  if (c.state === 'clear') return `None of the checks is over its limit. ${limits}`
  return `${c.flagged === 1 ? 'One check is' : `${c.flagged} checks are`} over the limit: see which below. ${limits}`
}
