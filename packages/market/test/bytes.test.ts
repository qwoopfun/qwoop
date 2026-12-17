import { describe, expect, it } from 'vitest'
import { eventSelector } from '../src/abi.js'
import { base32, base58, fromHex, toHex } from '../src/bytes.js'
import { createEventDecoder } from '../src/events.js'

const ascii = (s: string) => new TextEncoder().encode(s)

describe('byte encodings', () => {
  it('hex both ways, refusing what is not hex', () => {
    expect(toHex(Uint8Array.from([0, 15, 255]))).toBe('000fff')
    expect(fromHex('000FfF')).toEqual(Uint8Array.from([0, 15, 255]))
    expect(() => fromHex('abc')).toThrow('not hex')
    expect(() => fromHex('zz')).toThrow('not hex')
  })

  it('base32 without padding (RFC 4648 vectors), upper or lower case', () => {
    expect(['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar'].map((s) => base32(ascii(s)))).toEqual(['', 'MY', 'MZXQ', 'MZXW6', 'MZXW6YQ', 'MZXW6YTB', 'MZXW6YTBOI'])
    expect(base32(ascii('foobar'), true)).toBe('mzxw6ytboi')
  })

  it('base58 keeps leading zero bytes as 1s', () => {
    expect(base58(Uint8Array.from([0, 0, 1]))).toBe('112')
    expect(base58(ascii('hello world'))).toBe('StV1DL6CwTryKyV')
  })
})

describe('createEventDecoder', () => {
  const specs = { Paid: [['amount', 'uint64']] } as const
  const line = (body: number[]) => Uint8Array.from([...eventSelector('Paid', ['uint64']), ...body])
  it('decodes a known selector, renamed, and passes over anything else', () => {
    const d = createEventDecoder<{ name: string; amount: bigint }>(specs, { rename: (n) => `X${n}` })
    expect(d(line([0, 0, 0, 0, 0, 0, 0, 9]))).toEqual({ name: 'XPaid', amount: 9n })
    expect(d(Uint8Array.from([0x15, 0x1f, 0x7c, 0x75, 0, 0, 0, 0, 0, 0, 0, 9]))).toBeNull()
    expect(d(Uint8Array.from([1, 2]))).toBeNull()
  })
  it('throws on a malformed body, or gives null when asked to', () => {
    expect(() => createEventDecoder(specs)(line([1, 2]))).toThrow()
    expect(createEventDecoder(specs, { malformed: 'null' })(line([1, 2]))).toBeNull()
  })
})
