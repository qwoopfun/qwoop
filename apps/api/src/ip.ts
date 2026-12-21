import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP, isIPv4 } from 'node:net'
import type { FastifyRequest } from 'fastify'

/** The header the CDN adds on every request it forwards, carrying the shared origin secret. */
export const ORIGIN_SECRET_HEADER = 'x-qwoop-origin'

export interface ClientIpConfig {
  /**
   * Read the client IP from CF-Connecting-IP. Only honoured on requests that also carry the origin
   * secret, so a client that reaches the origin directly cannot pick its own IP.
   */
  trustCloudflare?: boolean
  /**
   * The secrets Cloudflare may add in ORIGIN_SECRET_HEADER (a transform rule); at least one is required
   * with trustCloudflare. Two while the secret is rotated: the new one is added here, then the rule
   * switches to it, then the old one is dropped.
   */
  originSecrets?: readonly string[]
  /**
   * A header the edge proxy overwrites with the client's IP on every request (Railway: x-real-ip),
   * lowercase. Opt-in: set it only where every request comes through that proxy, or a client could
   * pick its own IP. A missing or malformed value falls back to req.ip.
   */
  clientIpHeader?: string
}

const digest = (s: string) => createHash('sha256').update(s).digest()

/** Constant-time string comparison (hashing first makes the lengths equal). */
export function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected))
}

/**
 * Whether `given` hashes (SHA-256) to `expectedHex`, in constant time: the server keeps only the
 * hash of a key, so its own configuration never holds the key itself.
 */
export function matchesSecretHash(given: string, expectedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false
  return timingSafeEqual(digest(given), Buffer.from(expectedHex, 'hex'))
}

/** Whether the request carries one of the origin secrets (each compared in constant time, all of them). */
export function hasOriginSecret(headers: FastifyRequest['headers'], secrets: readonly string[] | undefined): boolean {
  const given = headers[ORIGIN_SECRET_HEADER]
  if (typeof given !== 'string' || secrets === undefined) return false
  let ok = false
  for (const s of secrets) if (s !== '' && sameSecret(given, s)) ok = true
  return ok
}

/**
 * The client's IP. Behind Cloudflare (opt-in), CF-Connecting-IP when the request proves it came
 * through Cloudflare with the origin secret; then, when configured (opt-in), the header the edge
 * proxy sets (Railway's X-Real-IP); otherwise req.ip, which Fastify reads from X-Forwarded-For only
 * as many hops as the proxies we trust.
 */
export function clientIp(req: Pick<FastifyRequest, 'ip' | 'headers'>, c: ClientIpConfig): string {
  if (c.trustCloudflare === true) {
    if (hasOriginSecret(req.headers, c.originSecrets)) {
      const cf = req.headers['cf-connecting-ip']
      const ip = typeof cf === 'string' ? cf.trim() : ''
      if (isIP(ip) !== 0) return ip
    }
  }
  if (c.clientIpHeader !== undefined && c.clientIpHeader !== '') {
    const v = req.headers[c.clientIpHeader]
    const ip = typeof v === 'string' ? v.trim() : ''
    if (isIP(ip) !== 0) return ip
  }
  return req.ip
}

/** The eight 16-bit groups of an IPv6 address, or null when it does not parse. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.split('%')[0]!.toLowerCase()
  // an embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (v4 !== null) {
    if (!isIPv4(v4[1]!)) return null
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number]
    s = `${s.slice(0, -v4[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const part = (h: string) => (h === '' ? [] : h.split(':').map((g) => Number.parseInt(g, 16)))
  const head = part(halves[0]!)
  const tail = halves.length === 2 ? part(halves[1]!) : []
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...tail]
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}

/**
 * The unit an IP counts as for limits: an IPv4 address itself, an IPv6 address by its /64 (one
 * subscriber usually holds a whole /64 and can rotate through it). IPv4-mapped IPv6 counts as IPv4.
 */
export function ipGroup(ip: string): string {
  if (isIPv4(ip)) return ip
  if (isIP(ip.split('%')[0]!) !== 6) return ip
  const g = ipv6Groups(ip)
  if (g === null) return ip
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`
}
