import { createHash, randomBytes } from 'node:crypto'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  type AbiType,
  AbiError,
  FACTORY_EVENT_SPECS,
  type FactoryEventName,
  decodeFactoryLog,
  decodeFactoryLogs,
  decodeTuple,
  encodeAddress,
  eventSelector,
  eventSignature,
  tupleSize,
} from '../src/index.js'

/** Test-only ARC-4 encoder for static tuples (addresses given as 32-byte public keys). */
function encodeTuple(types: readonly AbiType[], values: readonly (bigint | Uint8Array | boolean)[]): Uint8Array {
  const parts: number[] = []
  let i = 0
  while (i < types.length) {
    if (types[i] === 'bool') {
      let byte = 0
      let bit = 0
      while (i < types.length && types[i] === 'bool') {
        if (bit === 8) {
          parts.push(byte)
          byte = 0
          bit = 0
        }
        if (values[i] === true) byte |= 0x80 >> bit
        bit++
        i++
      }
      parts.push(byte)
      continue
    }
    if (types[i] === 'uint64') {
      const v = values[i] as bigint
      for (let k = 7; k >= 0; k--) parts.push(Number((v >> BigInt(8 * k)) & 0xffn))
    } else {
      parts.push(...(values[i] as Uint8Array))
    }
    i++
  }
  return Uint8Array.from(parts)
}

const sha512_256 = (s: string) => createHash('sha512-256').update(s).digest()

describe('abi', () => {
  it('encodes the zero address like algosdk', () => {
    expect(encodeAddress(new Uint8Array(32))).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ')
  })

  it('encodes any address with the sha512/256 checksum (checked with node:crypto)', () => {
    for (let k = 0; k < 20; k++) {
      const pk = randomBytes(32)
      const addr = encodeAddress(pk)
      expect(addr).toHaveLength(58)
      // decode base32 back and compare the checksum
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
      let bits = ''
      for (const ch of addr) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0')
      const bytes = Buffer.from(bits.slice(0, 36 * 8).match(/.{8}/g)!.map((b) => parseInt(b, 2)))
      expect(bytes.subarray(0, 32).equals(pk)).toBe(true)
      expect(bytes.subarray(32).equals(createHash('sha512-256').update(pk).digest().subarray(28))).toBe(true)
    }
  })

  it('computes ARC-28 selectors as sha512/256 of the signature', () => {
    for (const name of Object.keys(FACTORY_EVENT_SPECS) as FactoryEventName[]) {
      const types = FACTORY_EVENT_SPECS[name].map(([, t]) => t)
      expect(Buffer.from(eventSelector(name, types)).equals(sha512_256(eventSignature(name)).subarray(0, 4))).toBe(true)
    }
  })

  it('packs consecutive bools into one byte, most significant bit first', () => {
    const types: AbiType[] = ['bool', 'bool', 'uint64', 'bool']
    expect(tupleSize(types)).toBe(1 + 8 + 1)
    const bytes = Uint8Array.from([0b0100_0000, 0, 0, 0, 0, 0, 0, 0, 7, 0b1000_0000])
    expect(decodeTuple(types, bytes)).toEqual([false, true, 7n, true])
    const nine: AbiType[] = Array(9).fill('bool')
    expect(tupleSize(nine)).toBe(2)
    expect(decodeTuple(nine, Uint8Array.from([0xff, 0x80]))).toEqual(Array(9).fill(true))
  })

  it('rejects a body of the wrong size', () => {
    expect(() => decodeTuple(['uint64'], new Uint8Array(7))).toThrow(AbiError)
    expect(() => decodeTuple(['uint64'], new Uint8Array(9))).toThrow(AbiError)
  })

  it('round-trips random tuples', () => {
    const typeArb = fc.constantFrom<AbiType>('uint64', 'address', 'bool')
    fc.assert(
      fc.property(fc.array(typeArb, { minLength: 1, maxLength: 14 }), fc.integer(), (types, seed) => {
        let s = seed >>> 0
        const next = () => (s = (s * 1103515245 + 12345) >>> 0)
        const values = types.map((t) =>
          t === 'uint64' ? (BigInt(next()) << 32n) | BigInt(next()) : t === 'bool' ? next() % 2 === 0 : randomBytes(32),
        )
        const decoded = decodeTuple(types, encodeTuple(types, values))
        expect(decoded).toEqual(values.map((v) => (v instanceof Uint8Array ? encodeAddress(v) : v)))
      }),
    )
  })
})

describe('factory events', () => {
  it('decodes a Traded log', () => {
    const trader = randomBytes(32)
    const spec = FACTORY_EVENT_SPECS.Traded
    const values = [42n, trader, true, 5_000_000n, 123n, 30_000n, 15_000n, 5_000n, 4_950_000n, 999_999n]
    const body = encodeTuple(
      spec.map(([, t]) => t),
      values,
    )
    const log = Uint8Array.from([...sha512_256(eventSignature('Traded')).subarray(0, 4), ...body])
    const e = decodeFactoryLog(log)
    expect(e).toEqual({
      name: 'Traded',
      asset: 42n,
      trader: encodeAddress(trader),
      isBuy: true,
      algo: 5_000_000n,
      tokens: 123n,
      feeCreator: 30_000n,
      feePlatform: 15_000n,
      feeLiquidity: 5_000n,
      realAlgo: 4_950_000n,
      tokenReserve: 999_999n,
    })
  })

  it('ignores ABI return values and logs of other apps, and keeps the order', () => {
    const abiReturn = Uint8Array.from([0x15, 0x1f, 0x7c, 0x75, 0, 0, 0, 0, 0, 0, 0, 1])
    const swept = Uint8Array.from([
      ...sha512_256(eventSignature('PlatformSwept')).subarray(0, 4),
      ...encodeTuple(['address', 'uint64'], [randomBytes(32), 9n]),
    ])
    const settled = Uint8Array.from([
      ...sha512_256(eventSignature('CurveCompleted')).subarray(0, 4),
      ...encodeTuple(['uint64', 'uint64', 'uint64', 'uint64'], [1n, 2n, 3n, 4n]),
    ])
    expect(decodeFactoryLog(abiReturn)).toBeNull()
    expect(decodeFactoryLog(new Uint8Array(2))).toBeNull()
    expect(decodeFactoryLogs([swept, abiReturn, settled]).map((e) => e.name)).toEqual(['PlatformSwept', 'CurveCompleted'])
  })

  it("decodes the creator's first buy (CreatorBought) with the selector of its signature", () => {
    const creator = randomBytes(32)
    const signature = 'CreatorBought(uint64,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64)'
    expect(eventSignature('CreatorBought')).toBe(signature)
    const spec = FACTORY_EVENT_SPECS.CreatorBought
    const values = [42n, creator, 329_828_901n, 20_000_000_000_000n, 1_979_000n, 989_000n, 330_000n, 326_530_612n, 980_000_000_000_000n]
    const log = Uint8Array.from([
      ...sha512_256(signature).subarray(0, 4),
      ...encodeTuple(
        spec.map(([, t]) => t),
        values,
      ),
    ])
    expect(decodeFactoryLog(log)).toEqual({
      name: 'CreatorBought',
      asset: 42n,
      creator: encodeAddress(creator),
      algo: 329_828_901n,
      tokens: 20_000_000_000_000n,
      feeCreator: 1_979_000n,
      feePlatform: 989_000n,
      feeLiquidity: 330_000n,
      realAlgo: 326_530_612n,
      tokenReserve: 980_000_000_000_000n,
    })
  })

  it('keeps the Launched selector of older factories (the creator deposit field is now creatorBuy)', () => {
    const creator = randomBytes(32)
    const signature = 'Launched(uint64,uint64,address,uint64,uint64)'
    expect(eventSignature('Launched')).toBe(signature)
    const log = Uint8Array.from([
      ...sha512_256(signature).subarray(0, 4),
      ...encodeTuple(['uint64', 'uint64', 'address', 'uint64', 'uint64'], [3n, 42n, creator, 5_000_000n, 77n]),
    ])
    expect(decodeFactoryLog(log)).toEqual({ name: 'Launched', launchId: 3n, asset: 42n, creator: encodeAddress(creator), creatorBuy: 5_000_000n, round: 77n })
  })

  it('throws on a known selector with a malformed body', () => {
    const bad = Uint8Array.from([...sha512_256(eventSignature('Launched')).subarray(0, 4), 1, 2, 3])
    expect(() => decodeFactoryLog(bad)).toThrow(AbiError)
  })
})

describe('QwoopBuybackV2 events', async () => {
  const { BUYBACK_V2_EVENT_SPECS, decodeBuybackV2Log } = await import('../src/index.js')
  const arc56 = (await import('@qwoop/contracts/artifacts/qwoop_buyback_v2/QwoopBuybackV2.arc56.json', { with: { type: 'json' } })).default as {
    events?: { name: string; args: { type: string }[] }[]
    methods: { events?: { name: string; args: { type: string }[] }[] }[]
  }
  const fromSpec = new Map<string, string[]>()
  for (const e of [...(arc56.events ?? []), ...arc56.methods.flatMap((m) => m.events ?? [])]) fromSpec.set(e.name, e.args.map((a) => a.type))

  it('match the contract artifact, field for field', () => {
    for (const [name, spec] of Object.entries(BUYBACK_V2_EVENT_SPECS)) {
      expect(fromSpec.get(name), name).toEqual(spec.map(([, t]) => t))
    }
  })

  it('decodes a Harvested log and names it HarvestedV2', () => {
    const types = BUYBACK_V2_EVENT_SPECS.Harvested.map(([, t]) => t)
    const log = new Uint8Array([...eventSelector('Harvested', types), ...encodeTuple(types, [7n, 1_500_000n, 42n])])
    expect(decodeBuybackV2Log(log)).toEqual({ name: 'HarvestedV2', lpRemoved: 7n, algo: 1_500_000n, burned: 42n })
  })

  it('leaves the first buyback and other logs alone', () => {
    const v1 = ['uint64', 'uint64', 'uint64', 'bool', 'uint64', 'uint64'] as AbiType[]
    expect(decodeBuybackV2Log(new Uint8Array([...eventSelector('Poked', v1), ...encodeTuple(v1, [1n, 2n, 3n, true, 4n, 5n])]))).toBeNull()
    expect(decodeBuybackV2Log(new Uint8Array([1, 2, 3]))).toBeNull()
  })
})
