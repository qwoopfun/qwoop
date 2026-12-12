import { describe, expect, it } from 'vitest'
import { assetIdFrom } from '../lib/vestige'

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
