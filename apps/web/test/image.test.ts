import { describe, expect, it } from 'vitest'
import { cidOfUrl } from '../lib/image'

const CID = `bafkrei${'a'.repeat(52)}`

describe('cidOfUrl', () => {
  it('reads the CID of an ipfs:// or gateway link, and nothing else', () => {
    expect(cidOfUrl(`ipfs://${CID}`)).toBe(CID)
    expect(cidOfUrl(`https://gateway.pinata.cloud/ipfs/${CID}`)).toBe(CID)
    expect(cidOfUrl(`ipfs://${CID}/image.png`)).toBeNull()
    expect(cidOfUrl('https://example.com/frog.png')).toBeNull()
    expect(cidOfUrl(null)).toBeNull()
  })
})
