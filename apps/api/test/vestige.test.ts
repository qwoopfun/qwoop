import { describe, expect, it } from 'vitest'
import { type Supply, supplyFromRow, type SupplyRow, wholeUnits } from '../src/supply.js'
import {
  type CompatAsset,
  CompatInputError,
  INTERVAL_SPANS,
  MAX_ASSET_IDS,
  aggregateCandles,
  algoPerWhole,
  candlePlan,
  confidenceOf,
  labelParams,
  labelsOf,
  protocolParam,
  rankAssets,
  assetDetail,
  assetIdsParam,
  compatJson,
  denominatingParam,
  intParam,
  networkParam,
  orderParams,
  paginated,
  refuseUnsupported,
  sortAssets,
} from '../src/vestige.js'
import { DETAIL_NULLABLE, SCHEMAS, schemaProblems } from './vestige-schema.js'

/** The pure parts of the Vestige-compatible API and of the supply math, without a database. */

const issue = (f: () => unknown) => {
  try {
    f()
  } catch (e) {
    if (e instanceof CompatInputError) return e.issue
    throw e
  }
  throw new Error('no CompatInputError')
}

describe('request parsing', () => {
  it('reads asset_ids: whole numbers, deduplicated in order, capped', () => {
    expect(assetIdsParam({ asset_ids: '31566704, 386192725,31566704' }, true)).toEqual([31566704n, 386192725n])
    expect(assetIdsParam({}, false)).toBeUndefined()
    expect(issue(() => assetIdsParam({}, true))).toMatchObject({ loc: ['query', 'asset_ids'], type: 'missing' })
    for (const bad of ['abc', '1.5', '-3', '1e9', '1,,x', '99999999999999999999', '9223372036854775808']) expect(() => assetIdsParam({ asset_ids: bad }, true)).toThrow(CompatInputError)
    const many = Array.from({ length: MAX_ASSET_IDS + 1 }, (_, i) => i + 1).join(',')
    // Vestige's own words (the route answers them as a 406)
    expect(issue(() => assetIdsParam({ asset_ids: many }, true))).toMatchObject({ msg: 'Too many assets', type: 'too_many_assets' })
    // a repeated parameter is refused, not half read
    expect(() => assetIdsParam({ asset_ids: ['1', '2'] }, true)).toThrow(CompatInputError)
  })

  it('serves network 0 only, and prices in ALGO or USDC only', () => {
    expect(() => networkParam({})).not.toThrow()
    expect(() => networkParam({ network_id: '0' })).not.toThrow()
    expect(issue(() => networkParam({ network_id: '1' }))).toMatchObject({ loc: ['query', 'network_id'], type: 'unsupported_network' })
    expect(denominatingParam({})).toBe(0)
    expect(denominatingParam({ denominating_asset_id: '31566704' })).toBe(31566704)
    expect(issue(() => denominatingParam({ denominating_asset_id: '386192725' })).type).toBe('unsupported_denominating_asset')
  })

  it('takes whole numbers only, within bounds', () => {
    expect(intParam({ limit: '10' }, 'limit', { min: 1, max: 250, def: 50 })).toBe(10)
    expect(intParam({}, 'limit', { min: 1, max: 250, def: 50 })).toBe(50)
    for (const bad of ['0', '251', '-1', '1.0', '0x10', ' ', 'ten']) {
      if (bad.trim() === '') expect(intParam({ limit: bad }, 'limit', { min: 1, max: 250, def: 50 })).toBe(50)
      else expect(() => intParam({ limit: bad }, 'limit', { min: 1, max: 250, def: 50 })).toThrow(CompatInputError)
    }
  })

  it('sorts on the fields we hold, and refuses the filters we do not', () => {
    // Vestige's own default: id, newest first
    expect(orderParams({})).toEqual({ orderBy: 'id', orderDir: 'desc' })
    expect(orderParams({ order_by: 'volume1d', order_dir: 'asc' })).toEqual({ orderBy: 'volume1d', orderDir: 'asc' })
    expect(orderParams({ order_by: 'rank', order_dir: 'asc' })).toEqual({ orderBy: 'rank', orderDir: 'asc' })
    expect(() => orderParams({ order_by: 'views1d' })).toThrow(CompatInputError)
    expect(() => orderParams({ order_dir: 'up' })).toThrow(CompatInputError)
    expect(issue(() => refuseUnsupported({ created_at__gt: '1' })).type).toBe('unsupported_filter')
    for (const ok of ['include_labels', 'exclude_labels', 'rank__lt', 'market_cap__gt', 'protocol_id', 'limit']) expect(() => refuseUnsupported({ [ok]: '5' })).not.toThrow()
  })

  it('reads labels: only the ones we give, both ways', () => {
    expect(labelParams({})).toEqual({ include: null, exclude: [] })
    expect(labelParams({ include_labels: '9', exclude_labels: '8' })).toEqual({ include: [9], exclude: [8] })
    expect(issue(() => labelParams({ include_labels: '8,2' }))).toMatchObject({ loc: ['query', 'include_labels'], type: 'unsupported_label' })
    // excluding a label we do not compute would hand back what the client asked to drop
    expect(issue(() => labelParams({ exclude_labels: '8,7' }))).toMatchObject({ loc: ['query', 'exclude_labels'], type: 'unsupported_label' })
    expect(() => labelParams({ exclude_labels: 'x' })).toThrow(CompatInputError)
    expect(labelsOf(0n)).toEqual([9])
    expect(labelsOf(31566704n)).toEqual([8])
    expect(labelsOf(3802719869n)).toEqual([])
  })

  it('filters on the protocols we index, with Vestige’s and Nodely’s ids', () => {
    expect(protocolParam({})).toBeNull()
    expect(protocolParam({ protocol_id: '2' })).toBe('tinyman')
    expect(protocolParam({ protocol_id: '100' })).toBe('pact')
    expect(issue(() => protocolParam({ protocol_id: '3' })).type).toBe('unsupported_protocol')
  })

  it('gives a price confidence from the depth of its pool', () => {
    expect(confidenceOf(null, 5_000)).toBe(0)
    expect(confidenceOf(0, 5_000)).toBe(0)
    expect(confidenceOf(0.1, null)).toBe(0)
    expect(confidenceOf(0.1, 100)).toBe(0.5)
    expect(confidenceOf(0.1, 1_000)).toBeCloseTo(0.909, 3)
    // never sure of one pool's spot price
    expect(confidenceOf(0.1, 1e9)).toBe(0.99)
  })

  it('lowers it for an old reading of the reserves, and a little for a pool nobody trades', () => {
    const now = 1_800_000_000
    const c = (algo: number, tradeDays: number | null, readHours = 1) => confidenceOf(0.1, algo, { now, readAt: now - readHours * 3_600, tradeAt: tradeDays === null ? null : now - tradeDays * 86_400 })
    expect(c(50, 1)).toBeCloseTo(0.33, 2)
    expect(c(500, 30)).toBeCloseTo(0.75, 2)
    // deep and quiet since June still beats thin and traded yesterday
    expect(c(46_000, 176)).toBeCloseTo(0.76, 2)
    expect(c(46_000, null)).toBeCloseTo(0.748, 3)
    // a reading three days old halves it; a day old changes nothing
    expect(c(5_000, 3, 72)).toBeCloseTo(0.48, 2)
    expect(c(5_000, 3, 24)).toBe(c(5_000, 3, 0))
    // clocks a little apart never raise it
    expect(c(1e9, -1, -5)).toBe(0.99)
  })

  it('maps Vestige intervals (seconds) to our candle spans', () => {
    expect(INTERVAL_SPANS.get(60)).toBe('1m')
    expect(INTERVAL_SPANS.get(3600)).toBe('1h')
    expect(INTERVAL_SPANS.get(86400)).toBe('1d')
    expect(INTERVAL_SPANS.get(120)).toBeUndefined()
  })

  it('sums an interval we do not keep from the coarsest span that divides it, and refuses one none divides', () => {
    expect(candlePlan(3600)).toEqual({ span: '1h', spanSeconds: 3600, aggregate: false })
    expect(candlePlan(1800)).toEqual({ span: '15m', spanSeconds: 900, aggregate: true })
    expect(candlePlan(7200)).toEqual({ span: '1h', spanSeconds: 3600, aggregate: true })
    expect(candlePlan(604800)).toEqual({ span: '1d', spanSeconds: 86400, aggregate: true })
    expect(candlePlan(120)).toEqual({ span: '1m', spanSeconds: 60, aggregate: true })
    expect(candlePlan(90)).toBeNull()
    expect(candlePlan(1234)).toBeNull()
    expect(candlePlan(30)).toBeNull()
  })

  it('sums candles into epoch-aligned buckets: first open, last close, extremes, volumes added', () => {
    const c = (t: number, o: number, h: number, l: number, cl: number, v: number, rate = 1) => ({ t, open: o, high: h, low: l, close: cl, volumeAlgo: v, volumeDenom: v * rate })
    const out = aggregateCandles([c(0, 1, 2, 0.5, 1.5, 10), c(900, 1.5, 3, 1, 2, 5, 2), c(1800, 2, 2.5, 1.8, 2.2, 1)], 1800)
    expect(out).toEqual([
      { t: 0, open: 1, high: 3, low: 0.5, close: 2, volumeAlgo: 15, volumeDenom: 20 },
      { t: 1800, open: 2, high: 2.5, low: 1.8, close: 2.2, volumeAlgo: 1, volumeDenom: 1 },
    ])
    // a week starts on a Thursday, as the epoch did
    expect(aggregateCandles([c(86_400 * 8, 1, 1, 1, 1, 1)], 604_800)[0]!.t).toBe(604_800)
  })
})

describe('compatJson', () => {
  it('writes bigints as plain JSON numbers, and never touches a string that looks like one', () => {
    const json = compatJson({ id: 31566704n, total: 18446744073709551615n, name: '123', mark: '\u0000big:5', list: [1n, null] })
    expect(json).toBe('{"id":31566704,"total":18446744073709551615,"name":"123","mark":"\\u0000big:5","list":[1,null]}')
    expect(JSON.parse(json).id).toBe(31566704)
  })
})

const supply = (o: Partial<Supply> = {}): Supply => ({ assetId: 1n, decimals: 6, total: 1_000_000_000_000n, burned: null, locked: 0n, lockedTrusted: true, reserve: 0n, unsold: 0n, circulating: 1_000_000_000_000n, qwoop: null, ...o })
const asset = (o: Partial<CompatAsset> = {}): CompatAsset => ({
  rank: 2, amm: 'tinyman', reserveWhole: 400,
  id: 1n, name: 'One', ticker: 'ONE', decimals: 6, createdAt: null, priceAlgo: 0.5, volume1hAlgo: 1, volume1dAlgo: 10, volume7dAlgo: 70, swaps1h: 1, swaps1d: 5, swaps7d: 30,
  tvlAlgo: 200, supply: supply(), image: null, lastTradeAt: Math.floor(Date.now() / 1000) + 3_600, readAt: Math.floor(Date.now() / 1000), ...o,
})

describe('the AssetDetailSerializer rows', () => {
  it('match the Vestige schema, with the documented fields null', () => {
    const d = assetDetail(asset(), { price1h: 0.4, price1d: 0.3, price7d: null }, { id: 0, perAlgo: 1 })
    expect(schemaProblems('AssetDetailSerializer', JSON.parse(compatJson(d)), DETAIL_NULLABLE)).toEqual([])
    expect(d).toMatchObject({ rank: 2, confidence: 0.5, total_lockup: 400, id: 1n, price: 0.5, price1h: 0.4, price1d: 0.3, price7d: null, tvl: 200, total_supply: 1_000_000, circulating_supply: 1_000_000, market_cap: 500_000, fully_diluted_market_cap: 500_000, labels: [] })
    // every field the schema names, nothing more
    expect(Object.keys(d).sort()).toEqual(Object.keys(SCHEMAS.AssetDetailSerializer!.properties).sort())
    const page = paginated([d], { count: 1, limit: 50, offset: 0, orderBy: 'tvl', orderDir: 'desc' })
    expect(schemaProblems('PaginatedResponse_AssetDetailSerializer_NoneType_', JSON.parse(compatJson({ ...page, results: [] })))).toEqual([])
  })

  it('turns every ALGO number into USDC with one rate, and leaves counts and supplies alone', () => {
    const d = assetDetail(asset(), { price1h: 0.4, price1d: null, price7d: null }, { id: 31566704, perAlgo: 0.2 })
    expect(d).toMatchObject({ price: 0.1, price1h: 0.4 * 0.2, volume1d: 2, tvl: 40, swaps1d: 5, total_supply: 1_000_000, market_cap: 100_000 })
  })

  it('gives no market cap while the circulating supply is unknown', () => {
    const d = assetDetail(asset({ supply: supply({ reserve: null, circulating: null }) }), { price1h: null, price1d: null, price7d: null }, { id: 0, perAlgo: 1 })
    expect(d.market_cap).toBeNull()
    expect(d.circulating_supply).toBeNull()
    expect(d.fully_diluted_market_cap).toBe(500_000)
  })

  it('sorts with nulls last in both directions, then by id', () => {
    const list = [asset({ id: 3n, tvlAlgo: null }), asset({ id: 1n, tvlAlgo: 10 }), asset({ id: 2n, tvlAlgo: 30 }), asset({ id: 4n, tvlAlgo: 10 })]
    expect(sortAssets(list, 'tvl', 'desc').map((a) => a.id)).toEqual([2n, 1n, 4n, 3n])
    expect(sortAssets(list, 'tvl', 'asc').map((a) => a.id)).toEqual([1n, 4n, 2n, 3n])
    expect(sortAssets(list, 'id', 'asc').map((a) => a.id)).toEqual([1n, 2n, 3n, 4n])
  })

  it('ranks by tvl, deepest first, ALGO first whatever its tvl, ties by id', () => {
    const list = [asset({ id: 3n, tvlAlgo: null }), asset({ id: 1n, tvlAlgo: 10 }), asset({ id: 0n, tvlAlgo: 1 }), asset({ id: 2n, tvlAlgo: 30 }), asset({ id: 4n, tvlAlgo: 10 })]
    expect(rankAssets(list).map((a) => [a.id, a.rank])).toEqual([[0n, 1], [2n, 2], [1n, 3], [4n, 4], [3n, 5]])
    // order_by=rank asc is the deepest first, as on Vestige
    expect(sortAssets(rankAssets(list), 'rank', 'asc').map((a) => a.id)).toEqual([0n, 2n, 1n, 4n, 3n])
  })
})

const row = (o: Partial<SupplyRow> = {}): SupplyRow => ({
  asset_id: 9n, decimals: 6, total: '1000000000000000', launch_id: null, factory_app_id: null, status: null, has_reserve: false, reserve_balance: null, has_clawback: false,
  burned: null, curve_locked: null, token_reserve: null, locker_locked: null, ...o,
})

describe('the supply math', () => {
  it('a Qwoop launch after graduation: total minus the BurnVault and the active locks', () => {
    const s = supplyFromRow(row({ launch_id: 3n, factory_app_id: 7n, status: 'graduated', burned: '50000000000000', locker_locked: '100000000000000', curve_locked: '5', token_reserve: '7' }))
    expect(s).toMatchObject({ burned: 50_000_000_000_000n, locked: 100_000_000_000_000n, reserve: 0n, unsold: 0n, circulating: 850_000_000_000_000n, qwoop: { factoryAppId: 7n, launchId: 3n, status: 'graduated' } })
  })

  it('a Qwoop launch on its curve: the unsold tokens and the locked creator buy are out of circulation', () => {
    const s = supplyFromRow(row({ launch_id: 1n, factory_app_id: 7n, status: 'curve', burned: null, curve_locked: '20000000000000', token_reserve: '600000000000000' }))
    expect(s).toMatchObject({ burned: 0n, locked: 20_000_000_000_000n, unsold: 600_000_000_000_000n, circulating: 380_000_000_000_000n })
  })

  it('any other ASA: the reserve is out, burns are not tracked, a clawback voids the locks', () => {
    expect(supplyFromRow(row({ has_reserve: true, reserve_balance: '400000000000000', locker_locked: '100000000000000' }))).toMatchObject({ burned: null, reserve: 400_000_000_000_000n, locked: 100_000_000_000_000n, circulating: 500_000_000_000_000n, qwoop: null })
    expect(supplyFromRow(row({ has_reserve: true, reserve_balance: null }))).toMatchObject({ reserve: null, circulating: null })
    expect(supplyFromRow(row({ has_clawback: true, locker_locked: '100' }))).toMatchObject({ locked: 0n, lockedTrusted: false, circulating: 1_000_000_000_000_000n })
  })

  it('never goes below zero, nor locks more than the total', () => {
    expect(supplyFromRow(row({ total: '100', locker_locked: '500' }))).toMatchObject({ locked: 100n, circulating: 0n })
    expect(supplyFromRow(row({ total: '100', has_reserve: true, reserve_balance: '90', locker_locked: '50' }))).toMatchObject({ circulating: 0n })
  })

  it('writes whole tokens as plain decimals', () => {
    expect(wholeUnits(1_234_500_000n, 6)).toBe('1234.5')
    expect(wholeUnits(0n, 6)).toBe('0')
    expect(wholeUnits(7n, 0)).toBe('7')
    expect(wholeUnits(5n, 8)).toBe('0.00000005')
    expect(wholeUnits(18446744073709551615n, 6)).toBe('18446744073709.551615')
  })
})

describe('algoPerWhole', () => {
  it('moves the decimal point on the digits, so no float noise creeps in', () => {
    expect(algoPerWhole('0.0045', 8)).toBe(0.45)
    expect(algoPerWhole('0.0002', 6)).toBe(0.0002)
    expect(algoPerWhole('5', 6)).toBe(5)
    expect(algoPerWhole('123.5', 2)).toBe(0.01235)
    expect(algoPerWhole('7', 0)).toBe(0.000007)
    expect(algoPerWhole('0.000000000123', 18)).toBe(123)
    expect(algoPerWhole(null, 6)).toBeNull()
  })
})
