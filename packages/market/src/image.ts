/** CIDv0 (Qm…, base58) or CIDv1 in base32 (b…), the two forms IPFS links use. */
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,100})$/
export const isCid = (s: string): boolean => CID.test(s)

/**
 * The CID of a token URL: ipfs://<cid> or https://<gateway>/ipfs/<cid>, nothing after it. The
 * indexer stores it as launches.image_cid, the API serves its thumbnail, the web shows it.
 */
export function cidOfUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const m = /^ipfs:\/\/(?:ipfs\/)?([A-Za-z0-9]+)\/?$/.exec(url) ?? /^https:\/\/[^/\s]+\/ipfs\/([A-Za-z0-9]+)\/?$/.exec(url)
  return m && isCid(m[1]!) ? m[1]! : null
}
