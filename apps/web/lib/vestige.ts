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
