/**
 * Algorand address check without algosdk, for config the site reads at load (the team address):
 * importing algosdk for one check would put the whole SDK on every page. An address is the base32
 * of a 32-byte public key followed by the last 4 bytes of its SHA-512/256, 58 characters without
 * padding. Only the canonical spelling passes (the two spare bits of the last character are zero),
 * which is the one algosdk.encodeAddress writes and the chain reports.
 */

const MASK = (1n << 64n) - 1n
const rotr = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & MASK

/** floor(cbrt(n)), Newton's method from above. */
function icbrt(n: bigint): bigint {
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 3))
  for (;;) {
    const y = (2n * x + n / (x * x)) / 3n
    if (y >= x) return x
    x = y
  }
}

let K: bigint[] | null = null
/** SHA-512's round constants: the first 64 bits of the fractional parts of the cube roots of the first 80 primes. */
function roundConstants(): bigint[] {
  if (K) return K
  const primes: number[] = []
  for (let n = 2; primes.length < 80; n++) if (primes.every((p) => n % p !== 0)) primes.push(n)
  K = primes.map((p) => icbrt(BigInt(p) << 192n) & MASK)
  return K
}

/** SHA-512/256 (FIPS 180-4): SHA-512 with its own initial values, cut to 32 bytes. */
export function sha512_256(msg: Uint8Array): Uint8Array {
  const k = roundConstants()
  const H = [0x22312194fc2bf72cn, 0x9f555fa3c84c64c2n, 0x2393b86b6f53b151n, 0x963877195940eabdn, 0x96283ee2a88effe3n, 0xbe5e1e2553863992n, 0x2b0199fc2c85b8aan, 0x0eb72ddc81c52ca2n]
  const len = msg.length
  const size = ((len + 17 + 127) >> 7) << 7
  const buf = new Uint8Array(size)
  buf.set(msg)
  buf[len] = 0x80
  const bits = BigInt(len) * 8n
  for (let i = 0; i < 8; i++) buf[size - 1 - i] = Number((bits >> BigInt(8 * i)) & 0xffn)
  const W: bigint[] = new Array<bigint>(80).fill(0n)
  for (let off = 0; off < size; off += 128) {
    for (let t = 0; t < 16; t++) {
      let w = 0n
      for (let j = 0; j < 8; j++) w = (w << 8n) | BigInt(buf[off + t * 8 + j]!)
      W[t] = w
    }
    for (let t = 16; t < 80; t++) {
      const a = W[t - 15]!
      const b = W[t - 2]!
      const s0 = rotr(a, 1n) ^ rotr(a, 8n) ^ (a >> 7n)
      const s1 = rotr(b, 19n) ^ rotr(b, 61n) ^ (b >> 6n)
      W[t] = (W[t - 16]! + s0 + W[t - 7]! + s1) & MASK
    }
    let [a, b, c, d, e, f, g, h] = H as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint]
    for (let t = 0; t < 80; t++) {
      const S1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n)
      const ch = (e & f) ^ (~e & MASK & g)
      const T1 = (h + S1 + ch + k[t]! + W[t]!) & MASK
      const S0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const T2 = (S0 + maj) & MASK
      h = g
      g = f
      f = e
      e = (d + T1) & MASK
      d = c
      c = b
      b = a
      a = (T1 + T2) & MASK
    }
    const v = [a, b, c, d, e, f, g, h]
    for (let i = 0; i < 8; i++) H[i] = (H[i]! + v[i]!) & MASK
  }
  const out = new Uint8Array(32)
  for (let i = 0; i < 4; i++) for (let j = 0; j < 8; j++) out[i * 8 + j] = Number((H[i]! >> BigInt(56 - 8 * j)) & 0xffn)
  return out
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** Whether `a` is a well-formed Algorand address: 58 base32 characters whose last 4 bytes are the key's checksum. */
export function isAlgorandAddress(a: string): boolean {
  if (!/^[A-Z2-7]{58}$/.test(a)) return false
  const bytes: number[] = []
  let acc = 0
  let n = 0
  for (const ch of a) {
    acc = (acc << 5) | B32.indexOf(ch)
    n += 5
    if (n >= 8) {
      n -= 8
      bytes.push((acc >> n) & 0xff)
      acc &= (1 << n) - 1
    }
  }
  // 58 x 5 = 290 bits: 36 bytes and 2 spare bits, zero in the canonical spelling
  if (bytes.length !== 36 || acc !== 0) return false
  const sum = sha512_256(Uint8Array.from(bytes.slice(0, 32)))
  for (let i = 0; i < 4; i++) if (sum[28 + i] !== bytes[32 + i]) return false
  return true
}
