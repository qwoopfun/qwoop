import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { arc19Location, arc69Logo, imageOfMetadata, isArc3, logoLocation, tinymanListLogos } from '../src/logos.js'

describe('token logos from the sources wallets use', () => {
  it('builds the ARC-19 CID from the reserve address (the example of the ARC)', () => {
    const pk = algosdk.decodeAddress('EEQYWGGBHRDAMTEVDPVOSDVX3HJQIG6K6IVNR3RXHYOHV64ZWAEISS4CTI').publicKey
    expect(arc19Location('template-ipfs://{ipfscid:0:dag-pb:reserve:sha2-256}', pk)).toBe('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK')
    // CIDv1: raw and dag-pb with sha2-256 have their well-known prefixes; a path after it is kept
    expect(arc19Location('template-ipfs://{ipfscid:1:raw:reserve:sha2-256}', pk)).toMatch(/^ipfs:\/\/bafkrei[a-z2-7]{52}$/)
    expect(arc19Location('template-ipfs://{ipfscid:1:dag-pb:reserve:sha2-256}/meta.json', pk)).toMatch(/^ipfs:\/\/bafybei[a-z2-7]{52}\/meta\.json$/)
    expect(arc19Location('template-ipfs://{ipfscid:1:dag-cbor:reserve:sha2-256}', pk)).toBeNull()
    expect(arc19Location('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK', pk)).toBeNull()
  })

  it('keeps only ipfs locations and the two https hosts of the Tinyman list', () => {
    expect(logoLocation('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK#arc3')).toBe('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK')
    expect(logoLocation('https://ipfs.io/ipfs/QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK/logo.png')).toBe('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK/logo.png')
    expect(logoLocation('https://asa-list.tinyman.org/assets/31566704/icon.png')).toBe('https://asa-list.tinyman.org/assets/31566704/icon.png')
    // anything else is never fetched: other hosts, http, ports, credentials, internal names
    expect(logoLocation('https://evil.example/logo.png')).toBeNull()
    expect(logoLocation('http://asa-list.tinyman.org/x.png')).toBeNull()
    expect(logoLocation('https://asa-list.tinyman.org:8443/x.png')).toBeNull()
    expect(logoLocation('https://u:p@asa-list.tinyman.org/x.png')).toBeNull()
    expect(logoLocation('https://postgres.railway.internal/')).toBeNull()
    expect(logoLocation('ipfs://notacid')).toBeNull()
  })

  it('reads the picture of an ARC-3 JSON and an ARC-69 note', () => {
    expect(isArc3('ipfs://Qm…#arc3', 'Frog')).toBe(true)
    expect(isArc3('ipfs://Qm…', 'Frog@arc3')).toBe(true)
    expect(isArc3('https://frog.xyz', 'Frog')).toBe(false)
    expect(imageOfMetadata({ name: 'Frog', image: 'ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK' })).toBe('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK')
    expect(imageOfMetadata({ image: 'https://evil.example/x.png' })).toBeNull()
    const note = new TextEncoder().encode(JSON.stringify({ standard: 'arc69', media_url: 'ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK' }))
    expect(arc69Logo(note)).toBe('ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK')
    expect(arc69Logo(new TextEncoder().encode('{"standard":"arc3"}'))).toBeNull()
    expect(arc69Logo(new TextEncoder().encode('not json'))).toBeNull()
  })

  it('reduces the Tinyman list to logos, leaving out deleted and foreign entries', () => {
    const m = tinymanListLogos({
      '31566704': { logo: { png: 'https://asa-list.tinyman.org/assets/31566704/icon.png' }, deleted: false },
      '1': { logo: { png: 'https://asa-list.tinyman.org/assets/1/icon.png' }, deleted: true },
      '2': { logo: { png: 'https://elsewhere.example/2.png' } },
      x: {},
      '0': { logo: { png: 'https://asa-list.tinyman.org/assets/0/icon.png' } },
    })
    expect([...m.entries()]).toEqual([[31566704n, 'https://asa-list.tinyman.org/assets/31566704/icon.png']])
  })
})
