/**
 * A token's seal (D6, Neon): the geometric mark a token without an image gets, in place of a flat tile. It is drawn
 * from the token itself (its colour pair, which comes from its asset id, and its ticker), so the same token always
 * gets the same seal and two tokens rarely share one. The palette is the site's own, on the raised surface.
 */

export const SEAL_BG = '#0a1828'
const INK = ['#788bff', '#a5dbfb', '#3dffb0', '#5b6cff', '#f5b731'] as const

export type SealKind = 'rings' | 'quarters' | 'bands' | 'hex'
const KINDS: readonly SealKind[] = ['rings', 'quarters', 'bands', 'hex']

export interface Seal {
  readonly kind: SealKind
  /** The two strokes' colours, never the same. */
  readonly a: string
  readonly b: string
  /** A turn of the figure, in degrees (0, 45, 90 or 135). */
  readonly turn: number
}

/** FNV-1a over the seed's UTF-16 units: small, fast and spreads short strings well. */
function hash(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function sealOf(hue: readonly [number, number], ticker: string): Seal {
  const h = hash(`${hue[0]}:${hue[1]}:${ticker.toUpperCase()}`)
  const kind = KINDS[h % KINDS.length]!
  const ai = (h >>> 3) % INK.length
  // the second colour is a step of 1 to 4 away from the first: always a different one
  const bi = (ai + 1 + ((h >>> 7) % (INK.length - 1))) % INK.length
  return { kind, a: INK[ai]!, b: INK[bi]!, turn: ((h >>> 11) % 4) * 45 }
}
