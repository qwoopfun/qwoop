/**
 * Prizes the Qwoop team has awarded to tokens, kept here in the open (public repo) so anyone can check
 * them: one entry per winning token, keyed by its asset id on mainnet, with the transaction that paid
 * the prize from the treasury. A token page shows a small "winner" badge for these asset ids only (so a
 * copy of the token with the same name or ticker never gets it), and /compete#winners lists them with
 * the payments and what a prize means.
 *
 * A prize says the entry won that round, judged by the team: it is not an audit, an endorsement of the
 * token or advice. New winners are added by hand after the prize is paid. A winner later caught in a
 * scam or phishing can be taken off the site; its payment stays on the chain either way.
 */
export interface Award {
  /** The token's ticker and name, as the entry had them. */
  ticker: string
  name: string
  /** The round, as the competition page and the results post named it. */
  contest: string
  /** The badge's dated label for the round, e.g. "Dec '26". */
  round: string
  /** The prize category, in full and as the badge shows it. */
  category: string
  short: string
  /** The prize in whole ALGO, paid from the treasury. */
  prizeAlgo: number
  /** The payment's transaction id, on the network below. */
  paidTx: string
  /** When the prize was paid (UTC date). */
  paidOn: string
  network: 'mainnet'
}

// Qwoop competition, December 2026: entries closed 13 Dec 18:00 UTC, winners posted 15 Dec, prizes paid
// 16 Dec from the treasury (RIVA7IW4…ZA5TYQ): round 67,937,727 ($POQ) and 67,937,736 ($FLOOP)
const LIST: readonly (readonly [string, Award])[] = [
  ['3802723593', { ticker: 'POQ', name: 'Post Quantum', contest: 'Qwoop competition, Dec 2026', round: "Dec '26", category: 'Best utility', short: 'Best utility', prizeAlgo: 1000, paidTx: '3KJBYBTN5OKCUVX2GFUIKKJCSWRZAJU3PIGIP5ED4FMJLZQBUCVQ', paidOn: '2026-12-16', network: 'mainnet' }],
  ['3810642789', { ticker: 'FLOOP', name: 'floop', contest: 'Qwoop competition, Dec 2026', round: "Dec '26", category: 'Best meme token', short: 'Best meme', prizeAlgo: 500, paidTx: 'MPOM5YNYVVYMS2EFONX4N7CTER3MCLBKXYVYZSGTHQRSYXISTJUA', paidOn: '2026-12-16', network: 'mainnet' }],
]

/** Every prize, in the order they were awarded (a Map: no key like "toString" can hit an object's prototype). */
export const AWARDS: ReadonlyMap<string, Award> = new Map(LIST)

const SITE_NETWORK = process.env.NEXT_PUBLIC_QWOOP_NETWORK ?? 'testnet'

/** The prize of this asset id on this network, if it won one (an asset with the same id elsewhere gets nothing). */
export const awardOf = (asset: string | number | bigint, network: string = SITE_NETWORK): Award | undefined => {
  const a = AWARDS.get(String(asset))
  return a !== undefined && a.network === network ? a : undefined
}

/** The prize payment on an explorer. */
export const payoutUrl = (a: Award): string => `https://allo.info/tx/${a.paidTx}`
