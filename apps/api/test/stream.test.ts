import type { OutboxRow } from '@qwoop/db'
import { describe, expect, it } from 'vitest'
import { type AssetInfo, forStream, parseStreamQuery, ratio, toEvents, wholeUnits, type StreamFilter } from '../src/stream.js'

const A = (c: string) => c.repeat(58)
const row = (topic: string, payload: Record<string, unknown>): OutboxRow => ({ id: 7n, xid: '900', topic, payload, created_at: new Date() })
const base = { txid: 'TX1', eventIndex: 0, round: '68100000', time: '2026-12-21T18:00:00.000Z' }
const infos: Record<string, AssetInfo> = {
  '501': { name: 'Outside Cat', unitName: 'OCAT', decimals: 8, creator: A('C'), launched: false, hidden: false },
  '502': { name: 'Lucky Amber Koi', unitName: 'KOI', decimals: 6, creator: A('Q'), launched: true, hidden: false },
  '503': { name: 'Bad name', unitName: 'BAD', decimals: 6, creator: A('Z'), launched: true, hidden: true },
}
const info = (a: string) => infos[a]
const ok = (q: Record<string, unknown>) => {
  const r = parseStreamQuery(q)
  if (!r.ok) throw new Error(r.message)
  return r.filter
}

describe('parseStreamQuery', () => {
  it('takes every topic by default, 25 ALGO for every token and 5 for named ones', () => {
    const all = ok({})
    expect([...all.topics]).toEqual(['launch', 'trade', 'creator', 'lock', 'asset'])
    expect(all.assets).toBeNull()
    expect(all.minAlgoMicro).toBe(25_000_000n)
    const named = ok({ topics: 'trade', assets: '501, 0502' })
    expect([...named.assets!]).toEqual(['501', '502'])
    expect(named.minAlgoMicro).toBe(5_000_000n)
    expect(ok({ minAlgo: '12.5' }).minAlgoMicro).toBe(12_500_000n)
    expect(ok({ assets: '1', minAlgo: '5' }).minAlgoMicro).toBe(5_000_000n)
    expect(ok({ lastEventId: '1-2' }).topics.size).toBe(5)
  })

  it('refuses what it cannot take, saying why', () => {
    const bad = (q: Record<string, unknown>) => {
      const r = parseStreamQuery(q)
      return r.ok ? 'ok' : r.message
    }
    expect(bad({ topics: 'trade,whales' })).toMatch(/unknown topic: whales/)
    expect(bad({ topics: ',' })).toMatch(/at least one/)
    expect(bad({ topics: ['a', 'b'] })).toMatch(/one comma-separated list/)
    expect(bad({ assets: Array.from({ length: 51 }, (_, i) => i + 1).join(',') })).toMatch(/at most 50/)
    expect(bad({ assets: '12,abc' })).toMatch(/not an asset id: abc/)
    expect(bad({ assets: '18446744073709551616' })).toMatch(/not an asset id/)
    expect(bad({ minAlgo: '9.999999' })).toMatch(/at least 10/)
    expect(bad({ assets: '1', minAlgo: '4' })).toMatch(/at least 5/)
    expect(bad({ minAlgo: '1e3' })).toMatch(/plain decimal/)
    expect(bad({ topic: 'trade' })).toMatch(/unknown parameter: topic/)
  })
})

describe('units', () => {
  it('whole units as plain decimals, exact', () => {
    expect(wholeUnits('1234567', 6)).toBe('1.234567')
    expect(wholeUnits('1000000', 6)).toBe('1')
    expect(wholeUnits('5', 8)).toBe('0.00000005')
    expect(wholeUnits('18446744073709551615', 0)).toBe('18446744073709551615')
    expect(wholeUnits('12', null)).toBeNull()
    expect(wholeUnits('-1', 6)).toBeNull()
    expect(ratio(1n, 3n, 6)).toBe('0.333333')
    expect(ratio(5n, 0n)).toBeNull()
  })
})

describe('toEvents', () => {
  it('a Terminal swap: whole units at the token\'s decimals, the price per whole token, the venue and the page', () => {
    const [e] = toEvents(row('market.trade', { ...base, assetId: '501', side: 'sell', algo: '25000000', tokens: '5000000000', amm: 'pact', via: 'extern', trader: A('T'), priceAfter: '0.005' }), info)
    expect(e!.body).toEqual({
      v: 1, type: 'trade', round: 68100000, ts: '2026-12-21T18:00:00.000Z', txid: 'TX1', inner: null,
      data: { assetId: '501', name: 'Outside Cat', unitName: 'OCAT', decimals: 8, side: 'sell', algo: '25', tokens: '50', priceAlgo: '0.5', venue: 'pact', viaQwoopTerminal: false, trader: A('T'), isCreator: false, url: 'https://qwoop.fun/m/501' },
    })
    expect(e!.algoMicro).toBe(25_000_000n)
  })

  it('a curve trade and the creator\'s first buy: Qwoop\'s 6 decimals, the launch page, the creator marked', () => {
    const [buy] = toEvents(row('chain.Traded', { ...base, asset: '502', trader: A('T'), isBuy: true, algo: '10000000', tokens: '20000000000', launchId: '3', factoryAppId: '7' }), info)
    expect(buy!.body.data).toMatchObject({ side: 'buy', algo: '10', tokens: '20000', priceAlgo: '0.0005', venue: 'qwoop_curve', viaQwoopTerminal: true, isCreator: false, launchId: '3', url: 'https://qwoop.fun/t/502' })
    const [first] = toEvents(row('chain.CreatorBought', { ...base, asset: '502', creator: A('Q'), algo: '1000000', tokens: '1000000' }), info)
    expect(first!.body.data).toMatchObject({ side: 'buy', trader: A('Q'), isCreator: true })
    // a sell by the creator's wallet on the pool
    const [sell] = toEvents(row('market.trade', { ...base, assetId: '502', side: 'sell', algo: '9000000', tokens: '1', trader: A('Q'), via: 'qwoop' }), info)
    expect(sell!.isCreator).toBe(true)
  })

  it('launches and locks', () => {
    const [l] = toEvents(row('chain.Launched', { ...base, asset: '502', creator: A('Q'), creatorBuy: '2500000', launchId: '3', factoryAppId: '7' }), info)
    expect(l!.body).toMatchObject({ type: 'launch.created', data: { assetId: '502', launchId: '3', factoryAppId: '7', name: 'Lucky Amber Koi', unitName: 'KOI', creatorBuyAlgo: '2.5' } })
    const [g] = toEvents(row('chain.Graduated', { ...base, asset: '502', pool: A('P'), lpAsset: '900', poolAlgo: '50000000000', poolTokens: '1000000' }), info)
    expect(g!.body).toMatchObject({ type: 'launch.graduated', data: { pool: A('P'), lpAsset: '900', poolAlgo: '50000', poolTokens: '1' } })
    const [k] = toEvents(row('chain.LockerLocked', { ...base, id: '4', owner: A('O'), asset: '501', amount: '150000000', unlockAt: '1798761600' }), info)
    expect(k!.body).toMatchObject({ type: 'lock.created', data: { lockId: '4', assetId: '501', amount: '1.5', unlockAt: '2027-01-01T00:00:00.000Z', url: 'https://qwoop.fun/m/501' } })
    const [x] = toEvents(row('chain.LockerExtended', { ...base, id: '4', owner: A('O'), previousUnlockAt: '1798761600', unlockAt: '1830297600' }), info, (id) => (id === '4' ? '501' : undefined))
    expect(x!.body).toMatchObject({ type: 'lock.extended', data: { assetId: '501', unlockAt: '2028-01-01T00:00:00.000Z' } })
    expect(toEvents(row('chain.LockerExtended', { ...base, id: '5' }), info, () => undefined)).toEqual([])
  })

  it('leaves out a hidden token and what the stream does not carry', () => {
    expect(toEvents(row('chain.Traded', { ...base, asset: '503', isBuy: true, algo: '9000000', tokens: '1' }), info)).toEqual([])
    expect(toEvents(row('chain.Deposited', { ...base, asset: '502' }), info)).toEqual([])
    expect(toEvents(row('chain.Poked', { ...base }), info)).toEqual([])
  })
})

describe('forStream', () => {
  const f = (o: Partial<StreamFilter>): StreamFilter => ({ topics: new Set(['trade']), assets: null, minAlgoMicro: 25_000_000n, ...o })
  const trade = (algo: string, trader = A('T')) => toEvents(row('market.trade', { ...base, assetId: '502', side: 'buy', algo, tokens: '1', trader }), info)[0]!

  it('takes trades from the stream\'s minimum, only of its assets', () => {
    expect(forStream(f({}), trade('25000000'))).toHaveLength(1)
    expect(forStream(f({}), trade('24999999'))).toHaveLength(0)
    expect(forStream(f({ assets: new Set(['501']) }), trade('90000000'))).toHaveLength(0)
    expect(forStream(f({ topics: new Set(['launch']) }), trade('90000000'))).toHaveLength(0)
  })

  it('sends a creator\'s trade as creator.trade to those who follow creators, with the same txid', () => {
    const e = trade('6000000', A('Q'))
    expect(forStream(f({ topics: new Set(['creator']) }), e).map((b) => b.type)).toEqual(['creator.trade'])
    // under the trade minimum: only the creator event
    expect(forStream(f({ topics: new Set(['trade', 'creator']) }), e).map((b) => b.type)).toEqual(['creator.trade'])
    const big = trade('60000000', A('Q'))
    const both = forStream(f({ topics: new Set(['trade', 'creator']) }), big)
    expect(both.map((b) => b.type)).toEqual(['trade', 'creator.trade'])
    expect(both[0]!.txid).toBe(both[1]!.txid)
  })
})

describe('toEvents: contracts and control', () => {
  const info = (a: string) => ({ name: 'Cat', unitName: 'CAT', decimals: 6, creator: null, launched: false, hidden: a === '9', deleted: a === '8' })
  const row = (topic: string, payload: Record<string, unknown>) => ({ id: 1n, xid: '1', topic, payload, created_at: new Date() })
  it('a swap made by a contract: the transaction an explorer finds, the inner one apart', () => {
    const [e] = toEvents(row('market.trade', { ...base, txid: 'ABC/inner/4', assetId: '7', side: 'buy', algo: '9000000', tokens: '1' }), info)
    expect(e!.body).toMatchObject({ txid: 'ABC', inner: '4' })
  })
  it('an address of an ASA that moved or was dropped; a destroyed asset is told, its trades are not, a hidden one never', () => {
    const c = (assetId: string, o = {}) => toEvents(row('market.asset_changed', { ...base, assetId, field: 'freeze', from: 'F', to: null, sender: 'M', ...o }), info)
    expect(c('7')[0]).toMatchObject({ type: 'asset.changed', topic: 'asset', body: { data: { assetId: '7', unitName: 'CAT', field: 'freeze', from: 'F', to: null, sender: 'M', url: 'https://qwoop.fun/m/7' } } })
    expect(c('8', { field: 'destroyed', from: null })).toHaveLength(1)
    expect(toEvents(row('market.trade', { ...base, assetId: '8', algo: '9000000', tokens: '1' }), info)).toEqual([])
    expect(c('9')).toEqual([])
  })
})
