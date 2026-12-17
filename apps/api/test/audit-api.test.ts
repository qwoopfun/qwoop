import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool } from '@qwoop/db'
import sharp from 'sharp'
import { afterAll, describe, expect, it } from 'vitest'
import { abiReturnU64, algodStatus, chainNow, isNotFound, isSetAddress, nodeBusy } from '../src/algod.js'
import { buildApp } from '../src/app.js'
import { BytesLru, DecodeBusy, MAX_DECODE_QUEUE, decodeQueueLength, oneDecode, pngCopy } from '../src/images.js'
import { TOP_MAX_OFFSET, parseCursor } from '../src/routes/calls.js'
import { MAX_BUILDS_PER_IP, perKeyLimit, withDeadline } from '../src/routes/tx.js'

/** The API findings of the 16 Dec review (review notes of 16 Dec, A1-A8) that need neither Postgres nor LocalNet. */

describe('A6: one reading of an algod error status', () => {
  it('reads the status from the error or from its response', () => {
    expect(algodStatus({ status: 404 })).toBe(404)
    expect(algodStatus({ response: { status: 429 } })).toBe(429)
    // algosdk sets both; the error's own wins
    expect(algodStatus({ status: 500, response: { status: 500 } })).toBe(500)
    expect(algodStatus(new Error('socket hang up'))).toBeUndefined()
    expect(algodStatus(null)).toBeUndefined()
    expect(algodStatus({ status: 'x' })).toBeUndefined()
  })

  it('calls only a 404 "not found"', () => {
    expect(isNotFound({ response: { status: 404 } })).toBe(true)
    expect(isNotFound({ status: 404 })).toBe(true)
    expect(isNotFound({ status: 500 })).toBe(false)
    expect(isNotFound(new Error('timeout'))).toBe(false)
  })

  it('turns any other node failure into a 503 busy the client may retry', () => {
    expect(nodeBusy()).toMatchObject({ statusCode: 503, publicError: 'busy' })
  })

  it('reads a uint64 ABI return only from a last log of 151f7c75 + 8 bytes', () => {
    const ret = Uint8Array.from([0x15, 0x1f, 0x7c, 0x75, 0, 0, 0, 0, 0, 0, 1, 2])
    expect(abiReturnU64({ logs: [Uint8Array.from([1]), ret] })).toBe(258n)
    expect(abiReturnU64({ logs: [ret, Uint8Array.from([1])] })).toBeNull()
    expect(abiReturnU64({ logs: [Uint8Array.from([0x15, 0x1f, 0x7c, 0x76, 0, 0, 0, 0, 0, 0, 1, 2])] })).toBeNull()
    expect(abiReturnU64({})).toBeNull()
  })

  it('takes the chain clock from the last block, the wall clock when the node does not answer', async () => {
    const node = { status: () => ({ do: async () => ({ lastRound: 9n }) }), block: () => ({ headerOnly: () => ({ do: async () => ({ block: { header: { timestamp: 1_765_900_000n } } }) }) }) }
    expect(await chainNow(node)).toBe(1_765_900_000n)
    const down = { ...node, status: () => ({ do: async () => Promise.reject(new Error('timeout')) }) }
    const now = BigInt(Math.floor(Date.now() / 1000))
    expect(await chainNow(down)).toBeGreaterThanOrEqual(now)
  })

  it('calls an asset role set only for a real, non-zero address', () => {
    expect([undefined, null, '', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'].map(isSetAddress)).toEqual([false, false, false, false])
    expect(isSetAddress('BBBB')).toBe(true)
  })
})

describe('A3: the transaction builder per IP', () => {
  it('lets one key hold at most max slots, synchronously, and frees them on release', () => {
    const l = perKeyLimit(MAX_BUILDS_PER_IP)
    expect(MAX_BUILDS_PER_IP).toBe(2)
    expect([l.take('a'), l.take('a'), l.take('a')]).toEqual([true, true, false])
    expect(l.take('b')).toBe(true)
    l.release('a')
    expect(l.take('a')).toBe(true)
    l.release('a')
    l.release('a')
    l.release('b')
    expect(l.size()).toBe(0)
  })

  it('answers busy when the node takes too long', async () => {
    const never = new Promise<never>(() => {})
    await expect(withDeadline(never, 20)).rejects.toMatchObject({ statusCode: 503, publicError: 'busy' })
    expect(await withDeadline(Promise.resolve(7), 20)).toBe(7)
    await expect(withDeadline(Promise.reject(new Error('refused')), 20)).rejects.toThrow('refused')
  })
})

describe('A4: image decoding and copies', () => {
  it('refuses a decode at once when the queue is full, and takes them again once it drains', async () => {
    const gates: (() => void)[] = []
    const held = Array.from({ length: MAX_DECODE_QUEUE }, () => oneDecode(() => new Promise<number>((r) => gates.push(() => r(1)))))
    expect(decodeQueueLength()).toBe(MAX_DECODE_QUEUE)
    await expect(oneDecode(async () => 2)).rejects.toBeInstanceOf(DecodeBusy)
    await expect(oneDecode(async () => 2)).rejects.toMatchObject({ statusCode: 503, publicError: 'busy' })
    // they run one at a time: release each as it starts
    for (let k = 0; k < MAX_DECODE_QUEUE; k++) {
      while (gates.length === 0) await new Promise((r) => setTimeout(r, 1))
      gates.shift()!()
      await held[k]
    }
    expect(decodeQueueLength()).toBe(0)
    expect(await oneDecode(async () => 3)).toBe(3)
    // a failed decode frees its place too
    await expect(oneDecode(async () => Promise.reject(new Error('bad')))).rejects.toThrow('bad')
    expect(decodeQueueLength()).toBe(0)
  })

  it('keeps copies by recent use, under a count and a byte budget', () => {
    const lru = new BytesLru(3, 100)
    lru.set('a', Buffer.alloc(10))
    lru.set('b', Buffer.alloc(10))
    lru.set('c', Buffer.alloc(10))
    expect(lru.get('a')).toBeDefined() // a is now the most recent
    lru.set('d', Buffer.alloc(10))
    expect([lru.get('b'), lru.size]).toEqual([undefined, 3])
    lru.set('e', Buffer.alloc(90)) // over the bytes: the oldest (c, then a) go until it fits
    expect([lru.get('c'), lru.get('a'), lru.bytes, lru.size]).toEqual([undefined, undefined, 100, 2])
    lru.set('e', Buffer.alloc(5)) // a new value for a key counts once
    expect([lru.bytes, lru.size]).toEqual([15, 2])
  })

  it('makes the PNG copy of a thumbnail once', async () => {
    const thumb = await sharp({ create: { width: 256, height: 256, channels: 3, background: { r: 9, g: 9, b: 9 } } }).webp().toBuffer()
    const a = await pngCopy('test:png-once', thumb)
    expect((await sharp(a).metadata()).format).toBe('png')
    expect(await pngCopy('test:png-once', thumb)).toBe(a)
  })
})

describe('A8: feed cursors', () => {
  it('reads only what the API writes, and a 400 for anything else', () => {
    const id = '0b6a3c34-8a4e-4d9b-9a39-3f1e1c2d4e5f'
    expect(parseCursor('all', undefined)).toBeNull()
    expect(parseCursor('all', `1765000000000_${id}`)).toEqual({ at: new Date(1_765_000_000_000), id })
    expect(parseCursor('top', 'o40')).toEqual({ offset: 40 })
    expect(parseCursor('top', `o${TOP_MAX_OFFSET}`)).toEqual({ offset: TOP_MAX_OFFSET })
    for (const [tab, c] of [
      ['top', `o${TOP_MAX_OFFSET + 1}`],
      ['top', 'o99999'],
      ['top', 'x'],
      ['all', `9999999999999999_${id}`], // past the dates JavaScript (and Postgres) hold
      ['all', `1765000000000_${'-'.repeat(36)}`],
      ['all', `1765000000000_${id.replace(/-/g, 'a')}`],
      ['all', 'o40'],
    ] as const)
      expect(() => parseCursor(tab, c)).toThrow(expect.objectContaining({ statusCode: 400, message: 'invalid_cursor' }))
  })
})

describe('A7 and the headers: the app itself', () => {
  // nothing here reaches the database or the node: the pool connects lazily
  const pool = createPool({ connectionString: 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop', max: 1 })
  afterAll(async () => pool.end())
  const config = { origins: ['http://localhost'], domain: 'qwoop.test', genesisHash: '', factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 's' }

  it('refuses a write that carries the session cookie without an Origin, and one from another site', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    app.post('/test/w', async () => ({ ok: true }))
    try {
      const w = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/test/w', headers })
      expect((await w({ cookie: 'qwoop_session=abc' })).json()).toEqual({ error: 'origin_required' })
      expect((await w({ cookie: 'qwoop_session=abc', origin: 'https://evil.example' })).json()).toEqual({ error: 'origin_not_allowed' })
      expect((await w({ cookie: 'qwoop_session=abc', origin: 'http://localhost' })).json()).toEqual({ ok: true })
      // a public client without the cookie may leave Origin out
      expect((await w({})).json()).toEqual({ ok: true })
      expect((await w({ cookie: 'other=1' })).json()).toEqual({ ok: true })
    } finally {
      await app.close()
    }
  })

  it('sends a CSP of exactly two directives and forbids every frame', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    app.get('/test/h', async () => ({ ok: true }))
    try {
      const r = await app.inject({ method: 'GET', url: '/test/h' })
      expect(r.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none'")
      expect(r.headers['x-frame-options']).toBe('DENY')
      expect(r.headers['x-content-type-options']).toBe('nosniff')
    } finally {
      await app.close()
    }
  })
})
