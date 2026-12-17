/**
 * Turns a pasted Vestige link (vestige.fi/asset/<id>, also /asset-manager/<id>) or a bare asset ID into the token's
 * Market page. Pure parsing in the browser: nothing is fetched until /m/<id> loads.
 */
export function assetIdFrom(input: string): string | null {
  const s = input.trim()
  if (!s) return null
  const fromUrl = s.match(/\/asset(?:-manager)?\/(\d{1,20})(?:[/?#]|$)/)
  const id = fromUrl ? fromUrl[1] : /^\d{1,20}$/.test(s) ? s : null
  if (!id || BigInt(id) === 0n) return null
  return id.replace(/^0+/, '')
}

/** The most asset IDs one paste can import (the API takes 100 per request). */
export const IMPORT_MAX = 100
/** The largest asset ID the Qwoop database stores (a Postgres bigint). */
const MAX_ID = 2n ** 63n - 1n

export interface ParsedIds {
  /** Asset IDs in the order pasted, each once, at most IMPORT_MAX. */
  readonly ids: string[]
  /** Pieces that are neither an asset ID nor a Vestige asset link, as typed (at most 10 kept). */
  readonly bad: string[]
  /** IDs left out past IMPORT_MAX. */
  readonly over: number
}

/**
 * A pasted watchlist: asset IDs or Vestige asset links, one per line or separated by commas,
 * semicolons or spaces. Nothing is fetched here; the page previews the IDs through the Qwoop API.
 */
export function parseAssetIds(text: string): ParsedIds {
  const ids: string[] = []
  const seen = new Set<string>()
  const bad: string[] = []
  let over = 0
  for (const piece of text.slice(0, 20_000).split(/[\s,;]+/)) {
    if (piece === '') continue
    const id = assetIdFrom(piece)
    if (id === null || BigInt(id) > MAX_ID) {
      if (bad.length < 10) bad.push(piece.length > 40 ? `${piece.slice(0, 40)}…` : piece)
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    if (ids.length >= IMPORT_MAX) over++
    else ids.push(id)
  }
  return { ids, bad, over }
}

/** An Algorand address by its shape (58 base32 characters); the node checks the checksum. */
export const looksLikeAddress = (s: string): boolean => /^[A-Z2-7]{58}$/.test(s.trim())
