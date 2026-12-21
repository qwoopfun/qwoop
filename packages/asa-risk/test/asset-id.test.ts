import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { UINT64_MAX, parseAssetId } from '../src/asset-id.js'

describe('parseAssetId', () => {
  it('accepts canonical ids up to 2^64 - 1', () => {
    expect(parseAssetId('31566704')).toEqual({ id: 31566704n, canonical: '31566704' })
    expect(parseAssetId(UINT64_MAX.toString())?.id).toBe(UINT64_MAX)
  })

  it('refuses everything that is not one canonical spelling', () => {
    for (const raw of ['', '0', '031566704', '+31566704', ' 31566704', '31566704 ', '3.1', '1e9', '-1', '0x10', (UINT64_MAX + 1n).toString(), '١٢٣'])
      expect(parseAssetId(raw)).toBeNull()
  })

  it('round-trips: the canonical string of any uint64 above 0 parses back to itself', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: UINT64_MAX }), (n) => {
        const r = parseAssetId(n.toString())
        return r !== null && r.id === n && r.canonical === n.toString()
      }),
    )
  })
})
