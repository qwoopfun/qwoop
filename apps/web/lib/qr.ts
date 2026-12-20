/**
 * A small QR Code encoder for the share card: byte mode, error correction level M (default) or L,
 * versions 1 to 9 (up to 180 bytes at M, 230 at L), so the site needs no QR library. It follows ISO/IEC 18004 the way Project Nayuki's
 * reference encoder lays it out (MIT): data and Reed-Solomon blocks, interleaving, function patterns,
 * the zigzag placement, the eight masks and the format and version bits.
 *
 * `qr(text)` returns the module grid, `true` for a dark module, without the quiet zone (draw 4 light
 * modules around it). `mask` forces one of the eight masks, for tests; by default the mask with the
 * lowest penalty is used. Level L keeps a short link one version smaller, so the card can give it
 * the full 4-module quiet zone (Neon, 20 Dec).
 */

export type Ecl = 'L' | 'M'
// per level, versions 1-9 (ISO/IEC 18004 table 9); the format bits are L = 01, M = 00
const LEVELS: Record<Ecl, { ecc: readonly number[]; blocks: readonly number[]; format: number }> = {
  L: { ecc: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30], blocks: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2], format: 1 },
  M: { ecc: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22], blocks: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5], format: 0 },
}

function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2
    result -= (25 * numAlign - 10) * numAlign - 55
    if (ver >= 7) result -= 36
  }
  return result
}

function dataCodewords(ver: number, ecl: Ecl): number {
  return Math.floor(rawDataModules(ver) / 8) - LEVELS[ecl].ecc[ver]! * LEVELS[ecl].blocks[ver]!
}

// GF(2^8) with the polynomial x^8 + x^4 + x^3 + x^2 + 1
function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z & 0xff
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root)
      if (j + 1 < degree) result[j] = result[j]! ^ result[j + 1]!
    }
    root = gfMul(root, 0x02)
  }
  return result
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const result = divisor.map(() => 0)
  for (const b of data) {
    const factor = b ^ result.shift()!
    result.push(0)
    divisor.forEach((coef, i) => {
      result[i] = result[i]! ^ gfMul(coef, factor)
    })
  }
  return result
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return []
  const size = ver * 4 + 17
  const numAlign = Math.floor(ver / 7) + 2
  const step = Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2
  const result = [6]
  for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos)
  return result
}

export function qr(text: string, mask?: number, ecl: Ecl = 'M'): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)]
  const level = LEVELS[ecl]
  if (level === undefined) throw new RangeError('level must be L or M')
  let ver = 1
  while (ver <= 9 && 4 + 8 + bytes.length * 8 > dataCodewords(ver, ecl) * 8) ver++
  if (ver > 9) throw new RangeError(`text too long for this QR encoder (max ${dataCodewords(9, ecl) - 2} bytes at level ${ecl})`)
  if (mask !== undefined && !(Number.isInteger(mask) && mask >= 0 && mask <= 7)) throw new RangeError('mask must be 0-7')

  // data bits: byte mode, 8-bit count (versions 1-9), the bytes, terminator, pad
  const bits: number[] = []
  const put = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  put(0b0100, 4)
  put(bytes.length, 8)
  for (const b of bytes) put(b, 8)
  const capacity = dataCodewords(ver, ecl) * 8
  put(0, Math.min(4, capacity - bits.length))
  put(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0))

  // Reed-Solomon per block, then interleave
  const numBlocks = level.blocks[ver]!
  const eccLen = level.ecc[ver]!
  const rawCodewords = Math.floor(rawDataModules(ver) / 8)
  const numShort = numBlocks - (rawCodewords % numBlocks)
  const shortLen = Math.floor(rawCodewords / numBlocks)
  const divisor = rsDivisor(eccLen)
  const blocks: number[][] = []
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1))
    k += dat.length
    const block = [...dat, ...rsRemainder(dat, divisor)]
    if (i < numShort) block.splice(dat.length, 0, 0) // placeholder, skipped below
    blocks.push(block)
  }
  const codewords: number[] = []
  for (let i = 0; i < blocks[0]!.length; i++)
    blocks.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= numShort) codewords.push(block[i]!)
    })

  // function patterns
  const size = ver * 4 + 17
  const mods: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const set = (x: number, y: number, dark: boolean) => {
    mods[y]![x] = dark
    fn[y]![x] = true
  }
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const)
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || x >= size || y < 0 || y >= size) continue
        const d = Math.max(Math.abs(dx), Math.abs(dy))
        set(x, y, d !== 2 && d !== 4)
      }
  const align = alignmentPositions(ver)
  align.forEach((ax, i) =>
    align.forEach((ay, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) return
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }),
  )
  const drawFormat = (m: number) => {
    const d = (level.format << 3) | m
    let rem = d
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const b = ((d << 10) | rem) ^ 0x5412
    const bit = (i: number) => ((b >>> i) & 1) !== 0
    for (let i = 0; i <= 5; i++) set(8, i, bit(i))
    set(8, 7, bit(6))
    set(8, 8, bit(7))
    set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
    set(8, size - 8, true) // the dark module
  }
  drawFormat(0) // reserves the format areas
  if (ver >= 7) {
    let rem = ver
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const b = (ver << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((b >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const c = Math.floor(i / 3)
      set(a, c, dark)
      set(c, a, dark)
    }
  }

  // zigzag placement of the codewords
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++)
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!fn[y]![x] && i < codewords.length * 8) {
          mods[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0
          i++
        }
      }
  }

  const applyMask = (m: number) => {
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        if (fn[y]![x]) continue
        const flip = [
          (x + y) % 2 === 0,
          y % 2 === 0,
          x % 3 === 0,
          (x + y) % 3 === 0,
          (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
          ((x * y) % 2) + ((x * y) % 3) === 0,
          (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
          (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
        ][m]
        if (flip) mods[y]![x] = !mods[y]![x]
      }
  }

  let chosen = mask ?? -1
  if (chosen < 0) {
    let best = Number.POSITIVE_INFINITY
    for (let m = 0; m < 8; m++) {
      applyMask(m)
      drawFormat(m)
      const p = penalty(mods)
      if (p < best) {
        best = p
        chosen = m
      }
      applyMask(m) // undo (XOR)
    }
  }
  applyMask(chosen)
  drawFormat(chosen)
  return mods
}

/** The standard penalty: runs of five or more, 2x2 blocks, finder-like patterns, dark/light balance. */
function penalty(m: boolean[][]): number {
  const size = m.length
  let p = 0
  const lines: boolean[][] = []
  for (let y = 0; y < size; y++) lines.push(m[y]!)
  for (let x = 0; x < size; x++) lines.push(m.map((row) => row[x]!))
  const finder1 = [true, false, true, true, true, false, true, false, false, false, false]
  const finder2 = [...finder1].reverse()
  for (const line of lines) {
    let run = 1
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++
      else {
        if (run >= 5) p += 3 + (run - 5)
        run = 1
      }
    }
    for (let i = 0; i + 11 <= size; i++) {
      const seg = line.slice(i, i + 11)
      if (seg.every((v, k) => v === finder1[k]) || seg.every((v, k) => v === finder2[k])) p += 40
    }
  }
  for (let y = 0; y + 1 < size; y++)
    for (let x = 0; x + 1 < size; x++) {
      const c = m[y]![x]
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) p += 3
    }
  const dark = m.reduce((s, row) => s + row.filter(Boolean).length, 0)
  const total = size * size
  p += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10
  return p
}
