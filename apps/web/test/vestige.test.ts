import { describe, expect, it } from 'vitest'
import { IMPORT_MAX, assetIdFrom, looksLikeAddress, parseAssetIds } from '../lib/vestige'

describe('assetIdFrom (the /vestige box)', () => {
  it('reads Vestige asset links, with or without the scheme, query or trailing slash', () => {
    expect(assetIdFrom('https://vestige.fi/asset/700965019')).toBe('700965019')
    expect(assetIdFrom('vestige.fi/asset/31566704/')).toBe('31566704')
    expect(assetIdFrom('https://vestige.fi/asset/1284444444?tab=holders')).toBe('1284444444')
    expect(assetIdFrom('https://vestige.fi/asset-manager/1284444444')).toBe('1284444444')
    expect(assetIdFrom('  qwoop.fun/asset/3802719869  ')).toBe('3802719869')
  })

  it('takes a bare asset ID and drops leading zeros', () => {
    expect(assetIdFrom('700965019')).toBe('700965019')
    expect(assetIdFrom('00031566704')).toBe('31566704')
  })

  it('refuses anything else', () => {
    for (const bad of ['', '   ', '0', '000', 'VEST', 'vestige.fi', 'vestige.fi/asset/abc', 'vestige.fi/asset/12x', '123456789012345678901', '-5', '1.5']) {
      expect(assetIdFrom(bad)).toBeNull()
    }
  })
})

describe('parseAssetIds (the watchlist import)', () => {
  it('reads IDs and Vestige links on lines, with commas, semicolons or spaces, in order and once each', () => {
    const r = parseAssetIds('31566704\nhttps://vestige.fi/asset/700965019, 386192725;vestige.fi/asset/31566704/  0031566704\r\n\t3802719869')
    expect(r.ids).toEqual(['31566704', '700965019', '386192725', '3802719869'])
    expect(r.bad).toEqual([])
    expect(r.over).toBe(0)
  })

  it('reports what it cannot read, and IDs past the database range', () => {
    const r = parseAssetIds('KOI 123 vestige.fi/asset/abc 0 99999999999999999999 9223372036854775807')
    expect(r.ids).toEqual(['123', '9223372036854775807'])
    expect(r.bad).toEqual(['KOI', 'vestige.fi/asset/abc', '0', '99999999999999999999'])
  })

  it('stops at 100 IDs and counts the rest', () => {
    const r = parseAssetIds(Array.from({ length: 130 }, (_, i) => String(i + 1)).join(' '))
    expect(r.ids).toHaveLength(IMPORT_MAX)
    expect(r.ids[99]).toBe('100')
    expect(r.over).toBe(30)
  })

  it('keeps at most 10 bad pieces and shortens long ones', () => {
    const r = parseAssetIds(`${'x'.repeat(60)} ${Array.from({ length: 20 }, () => 'nope').join(' ')}`)
    expect(r.bad).toHaveLength(10)
    expect(r.bad[0]).toBe(`${'x'.repeat(40)}…`)
  })

  it('returns nothing for an empty paste', () => {
    expect(parseAssetIds('  \n , ; ')).toEqual({ ids: [], bad: [], over: 0 })
  })
})

describe('looksLikeAddress', () => {
  it('takes 58 base32 characters only', () => {
    expect(looksLikeAddress('W'.repeat(58))).toBe(true)
    expect(looksLikeAddress(` ${'A'.repeat(58)} `)).toBe(true)
    expect(looksLikeAddress('A'.repeat(57))).toBe(false)
    expect(looksLikeAddress(`${'A'.repeat(57)}1`)).toBe(false)
    expect(looksLikeAddress('a'.repeat(58))).toBe(false)
  })
})
