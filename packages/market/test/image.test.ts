import { describe, expect, it } from 'vitest'
import { cidOfUrl, isCid } from '../src/image.js'

const CID = `bafkrei${'a'.repeat(52)}`

describe('cidOfUrl', () => {
  it('reads the CID of ipfs:// and gateway links, and nothing else', () => {
    expect(cidOfUrl(`ipfs://${CID}`)).toBe(CID)
    expect(cidOfUrl(`ipfs://ipfs/${CID}/`)).toBe(CID)
    expect(cidOfUrl(`https://gateway.pinata.cloud/ipfs/${CID}`)).toBe(CID)
    expect(cidOfUrl(`ipfs://${CID}/logo.png`)).toBeNull()
    expect(cidOfUrl('https://example.com/frog.png')).toBeNull()
    expect(cidOfUrl('ipfs://bafy-test')).toBeNull()
    expect(cidOfUrl(undefined)).toBeNull()
  })

  it('accepts CIDv0 and base32 CIDv1 only', () => {
    expect(isCid('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG')).toBe(true)
    expect(isCid('../../etc/passwd')).toBe(false)
  })
})
