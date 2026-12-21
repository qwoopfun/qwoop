/** Display helpers. Money and percentages may have decimals; counts are whole numbers. */

const ADJ = ['Slow', 'Quiet', 'Lucky', 'Brave', 'Sleepy', 'Rapid', 'Gentle', 'Wild', 'Shy', 'Bold', 'Calm', 'Tiny', 'Grand', 'Witty', 'Odd', 'Swift']
const COL = ['Neon', 'Amber', 'Cobalt', 'Mint', 'Coral', 'Ivory', 'Indigo', 'Rust', 'Jade', 'Plum', 'Silver', 'Olive', 'Ruby', 'Teal', 'Onyx', 'Sky']
const ANI = ['Thrush', 'Otter', 'Frog', 'Heron', 'Lynx', 'Panda', 'Gecko', 'Moth', 'Badger', 'Koi', 'Raven', 'Yak', 'Ibis', 'Mole', 'Wren', 'Hare']

/** The colour behind each name's animal (the picture's background). */
const COL_HEX = ['#7CFF6B', '#FFB938', '#3D5AFE', '#7BE8C0', '#FF7A6B', '#F3EBD3', '#5B4BDB', '#C8582E', '#2BB58A', '#8E4585', '#B9C2CC', '#8A9A3B', '#E0245E', '#1FA6A6', '#2A2F36', '#6EC6FF']

function walletHash(address: string): number {
  let h = 2166136261
  for (let i = 0; i < 12; i++) h = Math.imul(h ^ address.charCodeAt(i), 16777619) >>> 0
  return h
}

/** A stable, readable name for a wallet address (like Pons), from its first characters. */
export function walletName(address: string): string {
  const h = walletHash(address)
  return `${ADJ[h & 15]}${COL[(h >>> 4) & 15]}${ANI[(h >>> 8) & 15]}`
}

/** The wallet's picture: the animal of its name on the colour of its name (/public/pfp/72: shown at 16 to 36 px, cached for good). */
export function walletPicture(address: string): { src: string; color: string } {
  const h = walletHash(address)
  return { src: `/pfp/72/${ANI[(h >>> 8) & 15]!.toLowerCase()}.webp`, color: COL_HEX[(h >>> 4) & 15]! }
}

export const shortAddress = (a: string) => `${a.slice(0, 5)}…${a.slice(-4)}`

const nf = (d: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 })

/** ALGO amounts: no decimals from 1,000 up, two below. */
export function fmtAlgo(v: number): string {
  if (v >= 1_000) return nf(0).format(v)
  return nf(2).format(v)
}

/** Compact ALGO for big numbers: 16.2K, 1.4M. */
export function fmtCompact(v: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v)
}

const SUB = '₀₁₂₃₄₅₆₇₈₉'

/**
 * A price per token, 4 significant digits. Below 0.0001 the run of zeros is written as a subscript
 * count, as DEX screens do: 0.0000001124 is "0.0₆1124" (six zeros after the point). `sig` asks for
 * more digits (the limit line shows the order form's price to its 6 digits).
 */
export function fmtPrice(v: number, sig = 4): string {
  if (v === 0 || !Number.isFinite(v)) return '0'
  const a = Math.abs(v)
  if (a >= 1e-4) return new Intl.NumberFormat('en-US', { maximumSignificantDigits: sig }).format(v)
  let zeros = Math.ceil(-Math.log10(a)) - 1
  let digits = Math.round(a * 10 ** (zeros + sig))
  // log10 of an exact power of ten can land either side: settle on `sig` digits
  while (digits >= 10 ** sig) digits = Math.round(a * 10 ** (--zeros + sig))
  while (digits < 10 ** (sig - 1) && zeros < 30) digits = Math.round(a * 10 ** (++zeros + sig))
  const tail = String(digits).replace(/0+$/, '') || '0'
  return `${v < 0 ? '-' : ''}0.0${[...String(zeros)].map((c) => SUB[Number(c)]).join('')}${tail}`
}

/** Dollars: cents from 1 up, a price's 4 significant digits below (with the subscript zeros). */
export function fmtUsd(v: number): string {
  if (Math.abs(v) >= 1) return '$' + nf(2).format(v)
  return '$' + fmtPrice(v)
}

/** Compact dollars for big numbers: $16.2K, $1.4M. */
export function fmtUsdCompact(v: number): string {
  return '$' + fmtCompact(v)
}

export function fmtTokens(v: number): string {
  return fmtCompact(Math.floor(v))
}

/** Basis points as a percentage with up to one decimal. */
export const fmtBps = (bps: number) => `${nf(1).format(bps / 100)}%`

/** "12s", "47m", "3h", "2d" ago. */
export function fmtAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s}s`
  if (s < 3_600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3_600)}h`
  return `${Math.floor(s / 86_400)}d`
}

/** The typographic minus (U+2212): as wide as the plus, so signed figures line up in a column. */
export const MINUS = '−'

/**
 * Signed percent change, always with its sign and one decimal (+38.0%, −2.1%), whole from 1,000% up
 * (+1,250%). A change that rounds to zero has no sign ("0.0%", never "−0.0%").
 */
export function fmtPct(v: number): string {
  if (!Number.isFinite(v)) return '0.0%'
  const a = Math.abs(v)
  const d = a < 1_000 ? 1 : 0
  const sign = Math.round(a * 10 ** d) === 0 ? '' : v > 0 ? '+' : MINUS
  return `${sign}${new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }).format(a)}%`
}

/** The colour of a change: green up, red down, none when it reads 0.0%. */
export const signClass = (pct: number): 'up' | 'dn' | '' => (fmtPct(pct) === '0.0%' ? '' : pct > 0 ? 'up' : 'dn')

/** A whole count with thousands separators: 5638 is "5,638". */
export function fmtInt(v: number): string {
  return nf(0).format(Math.round(v))
}

/** A transaction on Pera's explorer (Lora on LocalNet, which has no public explorer). */
export function explorerTx(txid: string): string {
  const network = process.env.NEXT_PUBLIC_QWOOP_NETWORK
  // LocalNet has no public explorer: Lora reads the local node
  if (network === 'localnet') return `https://lora.algokit.io/localnet/transaction/${txid}`
  const net = network === 'mainnet' ? '' : 'testnet.'
  return `https://${net}explorer.perawallet.app/tx/${txid}/`
}
