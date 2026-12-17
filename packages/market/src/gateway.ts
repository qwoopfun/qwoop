/**
 * The IPFS gateways the API (token images, Terminal logos) and the indexer (logo metadata) try, in
 * order, when QWOOP_IPFS_GATEWAYS is not set: Pinata first (it pins the uploads, and it served images
 * ipfs.io and dweb.link refused with 429 from Railway), then the public ones.
 */
export const DEFAULT_IPFS_GATEWAYS: readonly string[] = ['https://gateway.pinata.cloud', 'https://ipfs.io', 'https://dweb.link']

/**
 * A GET on an IPFS gateway that follows a redirect only inside that gateway (its own host, or a
 * <cid>.ipfs.<host> / <cid>.ipns.<host> subdomain, on the same scheme and port), at most 3 hops. A directory's
 * _redirects file can send a gateway anywhere; the API and the indexer must not follow it to another
 * host (an internal address, for one). A redirect it does not follow comes back as the 3xx, which is not ok.
 */
export async function fetchGateway(fetchFn: typeof fetch, url: string, signal: AbortSignal): Promise<Response> {
  const start = new URL(url)
  let u = start
  for (let hop = 0; ; hop++) {
    const r = await fetchFn(u.toString(), { signal, redirect: 'manual' })
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
    if (loc === null || hop === 3) return r
    const next = new URL(loc, u)
    const h = next.hostname
    const inside = h === start.hostname || h.endsWith(`.ipfs.${start.hostname}`) || h.endsWith(`.ipns.${start.hostname}`)
    if (next.protocol !== start.protocol || next.port !== start.port || !inside || next.username !== '' || next.password !== '') return r
    await r.body?.cancel()
    u = next
  }
}

/** A response body read up to `max` bytes; null (and the rest left unread) when it is longer. */
export async function readCapped(r: Response, max: number): Promise<Uint8Array | null> {
  if (r.body === null) return new Uint8Array(0)
  const reader = r.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
