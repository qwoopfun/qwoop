/**
 * The automatic filter for what people write on Qwoop (calls and on-chain theses), added 8 Dec 2026
 * after a round of insults and slurs on the calls feed. It refuses three things and nothing else:
 * slurs and insults aimed at people, text with no words in it, and a bare link. Price talk, FUD and
 * strong opinions stay: the moderators hide the rest by hand, in the public log.
 */

/** Letters a filter dodger swaps in, folded back before matching. */
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '!': 'i', '|': 'i', '3': 'e', '4': 'a', '@': 'a', '5': 's', $: 's', '7': 't', '8': 'b' }

/**
 * Matched on each word with only its letters left (so "n.i.g.g.e.r" does not slip through). No two
 * quantifiers in a row on the same letter ("n+n+" backtracked quadratically on a long run of n): a
 * repeat is written as {2,}.
 */
const SLURS = [/^n+i+g{2,}(e+r|a+|u+h)/, /^f+a+g+(o+t|s$|g|$)/, /^r+e+t+a+r+d/, /^k+i+k+e+s?$/, /^c+h+i+n+k+s?$/, /^s+p+i+c+s?$/, /^t+r+a+n{2,}(y|i+e)/]

/** Matched on the folded text, at word boundaries: insults at a person, not swearing in general. */
const INSULTS = [
  /\bmother ?f+u*c*k+(er|a|in)/,
  /\ba+s{2,} ?holes?\b/,
  /\bc+u+n+t+s?\b/,
  /\bf+u+c*k+ (you|u|off|ya|yall|y'all|this team|the team|the dev|dev)\b/,
  /\beat (my )?shit\b/,
  /\bk+y+s\b/,
  /\bkill (your ?self|urself)\b/,
  /\bgo die\b|\bdie (you|u|motherf|bitch)/,
  /\bb+i+t+c+h+e*s?\b/,
  /\bbroke ?ass\b/,
  /\bdumb ?f+u*c*k/,
  /\bpiece of shit\b/,
]

/**
 * One link, whole word. Checked word by word: the old single pattern for "only links" nested `\S+`
 * inside a repeated group and backtracked exponentially on text like "www.!www.!www.!… x" (CodeQL
 * js/redos), which a 2,000-character call or an on-chain thesis note could use to stall the API or
 * the indexer. Each word is tested on its own, so the work grows linearly with the text.
 */
const LINK = /^(?:https?:\/\/|ipfs:\/\/|www\.)\S+$/i

function linksOnly(text: string): boolean {
  const words = text.split(/\s+/).filter((w) => w.length > 0)
  return words.length > 0 && words.every((w) => LINK.test(w))
}

function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[01!|34@5$78]/g, (c) => LEET[c] ?? c)
    .replace(/\s+/g, ' ')
}

/** Why a text can't be posted, in words for the writer; null when it can. Never throws. */
export function textProblem(text: string): string | null {
  const t = text.trim()
  if (linksOnly(t)) return 'Add a few words on why: a bare link is not a call.'
  const letters = [...t].filter((c) => /\p{L}/u.test(c)).length
  if (letters < 3) return 'Write a few words: what do you see in this token?'
  const folded = fold(t)
  const words = folded.split(' ').map((w) => w.replace(/[^a-z]/g, ''))
  if (words.some((w) => SLURS.some((re) => re.test(w)))) return 'Slurs are not allowed on Qwoop.'
  if (INSULTS.some((re) => re.test(folded))) return 'Keep it about the token: insults are not allowed on Qwoop.'
  return null
}
