import { isCid } from './image.js'

/**
 * Logos for any Algorand token (the Terminal): where a token's picture is, from the sources wallets
 * and explorers use, in this order:
 *   1. Tinyman's asset list (asa-list.tinyman.org), the tokens Tinyman and Pera have verified;
 *   2. ARC-19: the asset URL is a template whose CID is the reserve address's public key;
 *   3. ARC-3: the asset URL (ipfs://) points to a JSON with an `image`;
 *   4. ARC-69: the note of the asset's latest configuration transaction is a JSON with `media_url`;
 *   5. a plain ipfs:// URL that is itself the picture (the Qwoop launches do this).
 * Only two kinds of location come out: ipfs://<cid>[/path], and https URLs on the hosts in
 * LOGO_HOSTS. The API fetches nothing else, so a token cannot make it call an arbitrary address.
 */

/** The https hosts a logo may be fetched from: Tinyman's list and the Pera CDN it links to. */
export const LOGO_HOSTS: readonly string[] = ['asa-list.tinyman.org', 'algorand-wallet-mainnet.b-cdn.net']

export type LogoSource = 'tinyman' | 'arc19' | 'arc3' | 'arc69' | 'url'

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58(bytes: Uint8Array): string {
  let n = 0n
  for (const b of bytes) n = n * 256n + BigInt(b)
  let out = ''
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out
    n /= 58n
  }
  for (const b of bytes) {
    if (b !== 0) break
    out = '1' + out
  }
  return out
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
function base32Lower(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const b of bytes) {
    buffer = ((buffer << 8) | b) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += B32[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(buffer << (5 - bits)) & 31]
  return out
}

const CODECS: Record<string, number> = { 'dag-pb': 0x70, raw: 0x55 }

/**
 * ARC-19: `template-ipfs://{ipfscid:<version>:<codec>:reserve:sha2-256}[/path]` and the reserve
 * address's 32-byte public key give `ipfs://<cid>[/path]`. Null for anything else.
 */
export function arc19Location(url: string, reservePublicKey: Uint8Array): string | null {
  const m = /^template-ipfs:\/\/\{ipfscid:([01]):([a-z-]+):reserve:sha2-256\}(\/[^\s]*)?$/.exec(url.trim())
  if (!m || reservePublicKey.length !== 32) return null
  const multihash = new Uint8Array([0x12, 0x20, ...reservePublicKey])
  let cid: string
  if (m[1] === '0') {
    if (m[2] !== 'dag-pb') return null
    cid = base58(multihash)
  } else {
    const codec = CODECS[m[2]!]
    if (codec === undefined) return null
    cid = 'b' + base32Lower(new Uint8Array([0x01, codec, ...multihash]))
  }
  return `ipfs://${cid}${m[3] ?? ''}`
}

/** ARC-3 by its markers: the URL ends with #arc3, or the asset name with @arc3 / arc3. */
export function isArc3(url: string, name: string): boolean {
  return /#arc3$/i.test(url.trim()) || /(@arc3|arc3)$/i.test(name.trim())
}

/**
 * A location as the API may fetch it, or null: ipfs://<cid>[/path] (also from an https gateway's
 * /ipfs/<cid> form), or https on LOGO_HOSTS. Fragments (#arc3, #i) are dropped.
 */
export function logoLocation(raw: string | null | undefined): string | null {
  if (!raw) return null
  const t = raw.trim()
  const hash = t.indexOf('#')
  const u = hash < 0 ? t : t.slice(0, hash)
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?([A-Za-z0-9]+)(\/[A-Za-z0-9._\-/%]*)?$/.exec(u) ?? /^https:\/\/[^/\s]+\/ipfs\/([A-Za-z0-9]+)(\/[A-Za-z0-9._\-/%]*)?$/.exec(u)
  if (ipfs) return isCid(ipfs[1]!) ? `ipfs://${ipfs[1]}${ipfs[2] && ipfs[2] !== '/' ? ipfs[2] : ''}` : null
  try {
    const p = new URL(u)
    if (p.protocol !== 'https:' || p.username || p.password || p.port) return null
    return LOGO_HOSTS.includes(p.hostname) ? p.toString() : null
  } catch {
    return null
  }
}

/** The picture named in an ARC-3 / ARC-19 / ARC-69 JSON: `image`, else `media_url`, else `image_url`. */
export function imageOfMetadata(json: unknown): string | null {
  if (json === null || typeof json !== 'object') return null
  const o = json as Record<string, unknown>
  for (const k of ['image', 'media_url', 'image_url']) {
    const v = o[k]
    if (typeof v === 'string' && v.length <= 512) {
      const loc = logoLocation(v)
      if (loc !== null) return loc
    }
  }
  return null
}

/** ARC-69: the picture in an asset configuration note (`{"standard":"arc69", "media_url": ...}`), or null. */
export function arc69Logo(note: Uint8Array | undefined): string | null {
  if (!note || note.length === 0 || note.length > 4_096) return null
  try {
    const j = JSON.parse(new TextDecoder().decode(note)) as Record<string, unknown>
    if (j.standard !== 'arc69') return null
    return imageOfMetadata(j)
  } catch {
    return null
  }
}

/** One entry of Tinyman's list (https://asa-list.tinyman.org/assets.json) reduced to its logo. */
export function tinymanListLogos(list: unknown): Map<bigint, string> {
  const out = new Map<bigint, string>()
  if (list === null || typeof list !== 'object') return out
  for (const [id, v] of Object.entries(list as Record<string, unknown>)) {
    // id 0 is ALGO itself, not an ASA
    if (!/^\d{1,20}$/.test(id) || BigInt(id) === 0n || v === null || typeof v !== 'object') continue
    const e = v as { deleted?: unknown; logo?: { png?: unknown } }
    if (e.deleted === true) continue
    const loc = typeof e.logo?.png === 'string' ? logoLocation(e.logo.png) : null
    if (loc !== null) out.set(BigInt(id), loc)
  }
  return out
}
