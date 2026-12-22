import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeedChange } from '../lib/api'
import { FEED_MAX, byToken, coveredFrom, heldOf, labelOf, readHeld, readName } from '../lib/controlAlert'

const A = 'A'.repeat(58)
const B = 'B'.repeat(58)
const c = (o: Partial<FeedChange>): FeedChange => ({ assetId: '1', name: 'One', unitName: 'ONE', field: 'freeze', from: A, to: B, final: false, round: 10, time: '2026-12-01T00:00:00.000Z', txid: 'T1', sender: A, ...o })
const at = (s: string) => Date.parse(s)

afterEach(() => vi.unstubAllGlobals())

describe('byToken', () => {
  it('groups by asset, latest first, and names the note after the latest change', () => {
    const r = byToken([c({ round: 12, to: null, final: true, time: '2026-12-03T00:00:00.000Z' }), c({ assetId: '2', unitName: '', round: 11 }), c({ field: 'manager', round: 9 })], 0)
    expect(r.map((t) => [t.assetId, t.id, t.changes.length])).toEqual([['1', '1.12', 2], ['2', '2.11', 1]])
    expect(r[0]!.changes[0]!.text).toBe('Freeze permanently removed')
    expect(labelOf(r[1]!)).toBe('One')
  })
  it('leaves out the reserve, what is older than asked, and the changes a wallet signed itself', () => {
    expect(byToken([c({ field: 'reserve' })], 0)).toEqual([])
    expect(byToken([c({})], at('2026-12-02T00:00:00Z'))).toEqual([])
    expect(byToken([c({})], 0, A)).toEqual([])
    expect(byToken([c({})], 0, B)).toHaveLength(1)
  })
})

describe('coveredFrom', () => {
  it('is the date asked for, unless a full page of the feed ends after it', () => {
    expect(coveredFrom([c({})], 5)).toBe(5)
    const full = Array.from({ length: FEED_MAX }, () => c({}))
    expect(coveredFrom(full, 5)).toBe(at('2026-12-01T00:00:00Z'))
    expect(coveredFrom(full, at('2026-12-10T00:00:00Z'))).toBe(at('2026-12-10T00:00:00Z'))
  })
})

describe('the wallet, from the node', () => {
  it('keeps what has a balance, and whether it is frozen', () => {
    expect([...heldOf({ assets: [{ 'asset-id': 1, amount: 5, 'is-frozen': true }, { 'asset-id': 2, amount: 0, 'is-frozen': true }, { 'asset-id': 3, amount: 1 }] })]).toEqual([['1', true], ['3', false]])
    expect(heldOf({}).size).toBe(0)
    expect(heldOf(null).size).toBe(0)
  })
  it('a node that refuses is an error, never an empty wallet', async () => {
    vi.stubGlobal('fetch', async () => new Response('quota', { status: 403 }))
    await expect(readHeld('mainnet', A)).rejects.toThrow('403')
    await expect(readHeld('localnet', A)).rejects.toThrow()
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }))
    expect((await readHeld('mainnet', A)).size).toBe(0)
  })
  it('names an asset, or falls back to its id', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ params: { name: 'Gold', 'unit-name': ' ' } }))
    expect(await readName('mainnet', '7')).toBe('Gold')
    vi.stubGlobal('fetch', async () => Promise.reject(new Error('offline')))
    expect(await readName('mainnet', '7')).toBe('#7')
  })
})
