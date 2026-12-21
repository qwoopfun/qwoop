import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool } from '@qwoop/db'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { describeMcp, handleMcp, MCP_PROTOCOL_VERSIONS, plain, type ReadRoute, TOOLS, toBase, whole } from '../src/mcp.js'

type Res = { jsonrpc: string; id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } }
const asked: string[] = []
const stub = (routes: Record<string, { status?: number; body: unknown }>): ReadRoute => async (path) => {
  asked.push(path)
  const hit = Object.entries(routes).find(([p]) => path.startsWith(p))
  return hit ? { status: hit[1].status ?? 200, body: hit[1].body } : { status: 404, body: { error: 'not_found' } }
}
const call = async (name: string, args: unknown, read: ReadRoute, risk = true) => (await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, read, { risk })) as Res
// text only (no structuredContent without an outputSchema): the JSON is in content[0].text
const structured = (r: Res) => {
  expect(r.result!.structuredContent).toBeUndefined()
  return JSON.parse((r.result!.content as { text: string }[])[0]!.text) as Record<string, unknown>
}

const MARKET_TOKEN = { assetId: '3802719869', name: 'Qwoop', unitName: 'QWOOP', decimals: 6, price: '0.0000123', change24hBps: -250, liquidityAlgo: '84000000000', volume24hAlgo: '1500.5', marketCapAlgo: '12300.1', traders24h: 41, amm: 'tinyman', verified: false, qwoop: { launchId: '7', factoryAppId: '1' }, total: '1000000000000000', creator: 'C'.repeat(58), links: null }

describe('MCP protocol', () => {
  it('initialize: the asked version when supported, else the newest; tools only, read only', async () => {
    for (const [asked, got] of [['2025-03-26', '2025-03-26'], ['1999-01-01', MCP_PROTOCOL_VERSIONS[0]]]) {
      const r = (await handleMcp({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 't', version: '1' } } }, stub({}))) as Res
      expect(r.result).toMatchObject({ protocolVersion: got, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'qwoop' } })
      expect(String(r.result!.instructions)).toContain('not investment advice')
    }
  })

  it('a notification gets no answer; a batch, a bad id and an unknown method get JSON-RPC errors', async () => {
    expect(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, stub({}))).toBeUndefined()
    expect(((await handleMcp([{ jsonrpc: '2.0', id: 1, method: 'ping' }], stub({}))) as Res).error!.code).toBe(-32600)
    expect(((await handleMcp({ jsonrpc: '2.0', id: {}, method: 'ping' }, stub({}))) as Res).error!.code).toBe(-32600)
    expect(((await handleMcp({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, stub({}))) as Res).error!.code).toBe(-32601)
    expect(((await handleMcp({ jsonrpc: '2.0', id: 3, method: 'ping' }, stub({}))) as Res).result).toEqual({})
  })

  it('lists every tool as read only, with an object schema and a description', async () => {
    const r = (await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, stub({}))) as Res
    const tools = r.result!.tools as { name: string; description: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[]
    // the risk scanner is off: its tool is not listed (an agent would call it anyway)
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name).filter((n) => n !== 'scan_token_risk'))
    const open = (await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, stub({}), { risk: true })) as Res
    expect((open.result!.tools as unknown[]).length).toBe(TOOLS.length)
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object')
      expect(t.description.length).toBeGreaterThan(40)
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    }
  })

  it('bad arguments and an unknown tool: the agent is told what is wrong, nothing is read', async () => {
    asked.length = 0
    const bad = await call('get_token', { assetId: '0x12' }, stub({}))
    expect(bad.result!.isError).toBe(true)
    expect(JSON.stringify(bad.result!.content)).toContain('assetId')
    expect((await call('search_tokens', { limit: 500 }, stub({}))).result!.isError).toBe(true)
    expect((await call('send_algo', {}, stub({}))).error!.code).toBe(-32602)
    expect((await call('scan_token_risk', { assetId: '1' }, stub({}), false)).error!.code).toBe(-32602)
    expect(asked).toEqual([])
  })
})

describe('MCP tools', () => {
  it('models send null for options and extra keys: both are taken as left out', async () => {
    asked.length = 0
    const r = await call('search_tokens', { query: null, sort: null, limit: 3, memesOnly: null, extra: 1 }, stub({ '/v1/market/tokens?': { body: { algoUsd: 0.2, tokens: [] } } }))
    expect(r.result!.isError).toBeUndefined()
    expect(asked).toEqual(['/v1/market/tokens?sort=trending&limit=3&kind=all'])
  })

  it('search_tokens reads the market list and answers in plain units, with the token page', async () => {
    asked.length = 0
    const r = await call('search_tokens', { query: 'qwoop', limit: 5, memesOnly: true }, stub({ '/v1/market/tokens?': { body: { algoUsd: 0.2, tokens: [MARKET_TOKEN] } } }))
    expect(asked).toEqual(['/v1/market/tokens?sort=trending&limit=5&kind=memes&q=qwoop&minLiquidity=0'])
    const t = (structured(r).tokens as Record<string, unknown>[])[0]!
    expect(t).toMatchObject({ assetId: '3802719869', priceAlgo: '0.0000123', liquidityAlgo: '84000', change24hPercent: -2.5, launchedOnQwoop: true, url: 'https://qwoop.fun/t/3802719869', venue: 'Tinyman v2' })
    expect(t).toMatchObject({ priceUsd: '0.00000246', volume24hAlgo: '1500.5', marketCapAlgo: '12300.1' })
  })

  it('get_token links a token not launched on Qwoop to its market page; a 404 is a tool error', async () => {
    const r = await call('get_token', { assetId: 31566704 }, stub({ '/v1/market/tokens/31566704': { body: { algoUsd: 0.2, token: { ...MARKET_TOKEN, assetId: '31566704', qwoop: null, amm: 'pact' } } } }))
    expect(structured(r)).toMatchObject({ url: 'https://qwoop.fun/m/31566704', venue: 'Pact', totalSupply: '1000000000' })
    // a venue it does not know is not guessed
    const odd = await call('get_token', { assetId: 7 }, stub({ '/v1/market/tokens/7': { body: { token: { ...MARKET_TOKEN, assetId: '7', amm: 'qwoop' } } } }))
    expect(structured(odd).venue).toBeNull()
    // a body without a token is a tool error, not a crash
    expect((await call('get_token', { assetId: 8 }, stub({ '/v1/market/tokens/8': { body: {} } }))).result!.isError).toBe(true)
    const missing = await call('get_token', { assetId: '5' }, stub({}))
    expect(missing.result!.isError).toBe(true)
  })

  it('get_prices asks the Vestige-compatible route once, ids deduplicated, in USDC when asked', async () => {
    asked.length = 0
    const r = await call('get_prices', { assetIds: ['3802719869', 3802719869, '31566704', 0], quote: 'USDC' }, stub({ '/vestige/v4/assets/price': { body: [{ asset_id: 3802719869, price: 4.12e-9, confidence: 1 }, { asset_id: 31566704, price: 0, confidence: 0 }, { asset_id: 0, price: 0.21, confidence: 1 }] } }))
    expect(asked).toEqual(['/vestige/v4/assets/price?asset_ids=3802719869,31566704,0&denominating_asset_id=31566704'])
    // a price nobody indexes is null, never 0 (a model reads 0 as worthless); small prices never in 1e-9 notation
    expect(structured(r)).toEqual({ quote: 'USDC', prices: [{ assetId: '3802719869', indexed: true, price: '0.00000000412', confidence: 1 }, { assetId: '31566704', indexed: false, price: null, confidence: 0 }, { assetId: '0', indexed: true, price: '0.21', confidence: 1 }] })
  })

  it('scan_token_risk, once open, carries the note that no attention fact is not a safety verdict', async () => {
    const r = await call('scan_token_risk', { assetId: '3802719869' }, stub({ '/v1/risk/': { body: { facts: [] } } }))
    expect(String(structured(r).note)).toContain('not make a token safe')
    expect((await call('scan_token_risk', { assetId: '5' }, stub({ '/v1/risk/': { status: 503, body: {} } }))).result!.isError).toBe(true)
  })

  it('get_swap_quote on a pool: the Terminal estimate in whole units, the route, and a link with the trade filled in', async () => {
    asked.length = 0
    const r = await call('get_swap_quote', { assetId: 3802719869, side: 'buy', amount: '25' }, stub({
      '/v1/market/tokens/3802719869': { body: { token: MARKET_TOKEN } },
      '/v1/tx/quote': { body: { out: '1234567890', terminalFee: '250000', terminalFeeBps: '100', venue: 'split', split: { tinymanIn: '19800000', pactIn: '4950000' }, priceImpactBps: '41', tinymanBuysPaused: false } },
    }))
    expect(asked).toEqual(['/v1/market/tokens/3802719869', '/v1/tx/quote?assetId=3802719869&side=buy&amount=25000000'])
    expect(structured(r)).toMatchObject({
      pay: { amount: '25', unit: 'ALGO' },
      receiveEstimate: { amount: '1234.56789', unit: 'QWOOP' },
      terminalFeeAlgo: '0.25',
      terminalFeePercent: 1,
      route: { venue: 'Tinyman v2 and Pact', tinymanPercent: 80 },
      priceImpactPercent: 0.41,
      tradeUrl: 'https://qwoop.fun/t/3802719869?side=buy&amount=25',
    })
    // a sell: the token's decimals, ALGO out
    asked.length = 0
    const s = await call('get_swap_quote', { assetId: '31566704', side: 'sell', amount: 1.5 }, stub({
      '/v1/market/tokens/31566704': { body: { token: { ...MARKET_TOKEN, assetId: '31566704', unitName: 'USDC', qwoop: null } } },
      '/v1/tx/quote': { body: { out: '7425000', terminalFee: '75000', terminalFeeBps: '100', venue: 'tinyman', split: null, priceImpactBps: '36' } },
    }))
    expect(asked[1]).toBe('/v1/tx/quote?assetId=31566704&side=sell&amount=1500000')
    expect(structured(s)).toMatchObject({ pay: { amount: '1.5', unit: 'USDC' }, receiveEstimate: { amount: '7.425', unit: 'ALGO' }, route: { venue: 'Tinyman v2' }, tradeUrl: 'https://qwoop.fun/m/31566704?side=sell&amount=1.5' })
  })

  it('get_swap_quote: what the Terminal would refuse is said as such; an amount it cannot read is refused before any read', async () => {
    const r = await call('get_swap_quote', { assetId: '9', side: 'buy', amount: '100000' }, stub({
      '/v1/market/tokens/9': { body: { token: { ...MARKET_TOKEN, assetId: '9' } } },
      '/v1/tx/quote': { status: 422, body: { error: 'refused', message: 'This trade alone would move the price more than 50%: try a smaller amount.' } },
    }))
    expect(r.result!.isError).toBe(true)
    expect(JSON.stringify(r.result!.content)).toContain('would refuse this trade: This trade alone')
    asked.length = 0
    const bad = await call('get_swap_quote', { assetId: '9', side: 'buy', amount: '1.1234567' }, stub({ '/v1/market/tokens/9': { body: { token: { ...MARKET_TOKEN, assetId: '9' } } } }))
    expect(JSON.stringify(bad.result!.content)).toContain('at most 6 decimals')
    expect(asked).toEqual(['/v1/market/tokens/9'])
  })

  it('get_swap_quote on the bonding curve: the curve quote, its fees and the launch page', async () => {
    asked.length = 0
    const r = await call('get_swap_quote', { assetId: '3810642789', side: 'buy', amount: '10' }, stub({
      '/v1/market/tokens/3810642789': { status: 404, body: {} },
      '/v1/assets/3810642789': { body: { launchId: '12', factoryAppId: '3802288143' } },
      '/v1/quote': { body: { phase: 'curve', side: 'buy', tokensOut: '5000000000000', fee: '150000', refund: '0', completesCurve: false, exact: true } },
    }))
    expect(asked[2]).toBe('/v1/quote?launchId=12&factory=3802288143&side=buy&amount=10000000')
    expect(structured(r)).toMatchObject({ stage: 'bonding curve', receiveEstimate: { amount: '5000000', unit: 'token' }, curveFeesAlgo: '0.15', tradeUrl: 'https://qwoop.fun/t/3810642789?side=buy&amount=10' })
    expect(structured(r).refundAlgo).toBeUndefined()
    // in the Window there is no price yet: the API's reason reaches the agent
    const w = await call('get_swap_quote', { assetId: '5', side: 'buy', amount: '1' }, stub({ '/v1/market/tokens/5': { status: 404, body: {} }, '/v1/assets/5': { body: { launchId: '1', factoryAppId: '2' } }, '/v1/quote': { status: 409, body: { message: 'In the Window every depositor pays the same price: deposit instead of buying.' } } }))
    expect(JSON.stringify(w.result!.content)).toContain('In the Window')
  })

  it('get_token_candles: a pool token reads the Terminal candles, a curve launch its own; prices stay exact, volume in ALGO', async () => {
    asked.length = 0
    const c = { t: 1797868800, o: '0.000595720473995638', h: '0.0006', l: '0.0005', c: '0.000595887534595559', v: '10000000', buys: 1, sells: 0 }
    const r = await call('get_token_candles', { assetId: '3802719869', span: '1h', limit: 2 }, stub({
      // the stub matches by prefix: the longer path first
      '/v1/market/tokens/3802719869/candles': { body: { span: '1h', candles: [c] } },
      '/v1/market/tokens/3802719869': { body: { token: MARKET_TOKEN } },
    }))
    expect(asked).toEqual(['/v1/market/tokens/3802719869', '/v1/market/tokens/3802719869/candles?span=1h&limit=2'])
    expect(structured(r)).toMatchObject({ priceUnit: 'ALGO per whole token', candles: [{ time: '2026-12-21T16:00:00.000Z', open: '0.000595720473995638', close: '0.000595887534595559', volumeAlgo: '10', buys: 1, sells: 0 }] })
    asked.length = 0
    const l = await call('get_token_candles', { assetId: '3810642789', span: null, limit: null }, stub({
      '/v1/market/tokens/3810642789': { status: 404, body: {} },
      '/v1/assets/3810642789': { body: { launchId: '12', factoryAppId: '3802288143' } },
      '/v1/launches/12/candles': { body: { span: '1h', candles: [] } },
    }))
    expect(asked[2]).toBe('/v1/launches/12/candles?factory=3802288143&span=1h&limit=48')
    expect(structured(l)).toMatchObject({ candles: [], note: 'No indexed trades in this range.' })
    const none = await call('get_token_candles', { assetId: '77' }, stub({ '/v1/market/tokens/77': { status: 404, body: {} }, '/v1/assets/77': { status: 404, body: {} } }))
    expect(none.result!.isError).toBe(true)
  })

  it('toBase: whole amounts to base units, refusing what it cannot represent', () => {
    expect(toBase('25', 6)).toBe(25_000_000n)
    expect(toBase('0.000001', 6)).toBe(1n)
    expect(toBase('1.5', 0)).toBeNull()
    expect(toBase('0', 6)).toBeNull()
    expect(toBase('-1', 6)).toBeNull()
    expect(toBase('1e3', 6)).toBeNull()
  })

  it('holders, supply and platform totals come in whole tokens and whole ALGO', async () => {
    const h = await call('get_top_holders', { assetId: '9' }, stub({ '/v1/market/tokens/9/holders': { body: { decimals: 2, complete: true, top10Bps: 4012, holders: [{ address: 'A', amount: '12345', locked: '0', bps: 1234, label: null }] } } }))
    expect(structured(h)).toEqual({ complete: true, top10Percent: 40.12, holders: [{ address: 'A', amount: '123.45', locked: '0', percent: 12.34, label: null }] })
    const s = await call('get_supply', { assetId: '9' }, stub({ '/v1/supply/9': { body: { assetId: '9', decimals: 2, total: '100000', whole: { total: '1000', burned: null, locked: '0', reserve: '0', unsold: '0', circulating: '1000' }, qwoop: null, method: {} } } }))
    expect(structured(s)).toMatchObject({ total: '1000', burned: null, circulating: '1000', launchedOnQwoop: false })
    const p = await call('get_platform_stats', {}, stub({ '/v1/platform': { body: { launches: 3, volume: '2500000', feesToCreators: '1000', feesToPlatform: '0', sweptToBuyback: '1', buyback: { pokes: 2, spent: '5000000', burned: '7000000', treasuryCut: '0' }, tokensBurnedByHarvests: '1500000' } } }))
    expect(structured(p)).toMatchObject({ volumeAlgo: '2.5', feesToCreatorsAlgo: '0.001', sweptToBuybackAlgo: '0.000001', buyback: { runs: 2, spentAlgo: '5', qwoopBurned: '7' }, tokensBurnedByHarvests: '1.5' })
  })

  it('an error no tool expected is -32603 for the agent and reported to the server, never a 500', async () => {
    const seen: unknown[] = []
    const boom: ReadRoute = async () => {
      throw new Error('db down')
    }
    const r = (await handleMcp({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_token', arguments: { assetId: 1 } } }, boom, { risk: false, onError: (e) => seen.push(e) })) as Res
    expect(r.error).toEqual({ code: -32603, message: 'internal error' })
    expect(seen).toHaveLength(1)
  })

  it('plain and whole: decimal strings, never exponent notation, null when unknown', () => {
    expect(plain(4.12e-9)).toBe('0.00000000412')
    expect(plain(1234567.891, 6)).toBe('1234570')
    expect(plain(0.21)).toBe('0.21')
    expect(plain('0.0000123')).toBe('0.0000123')
    expect(plain(-2.5e-7)).toBe('-0.00000025')
    expect(plain(NaN)).toBeNull()
    expect(plain(null)).toBeNull()
    expect(whole('1000000', 6)).toBe('1')
    expect(whole('5', null)).toBeNull()
    expect(whole('1.5', 6)).toBeNull()
  })

  it('the log line names the method, the tool, the client and the error, never the arguments', () => {
    expect(describeMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-ai', version: '0.1' } } }, {})).toEqual({ method: 'initialize', tool: null, client: 'claude-ai/0.1', error: null })
    expect(describeMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_token', arguments: { assetId: 1 } } }, { result: { isError: true } })).toEqual({ method: 'tools/call', tool: 'get_token', client: null, error: 'tool' })
    expect(describeMcp([1], { error: { code: -32600 } }).error).toBe(-32600)
  })

  it('a rate limit reaches the agent as a tool error it can act on', async () => {
    const r = await call('get_top_holders', { assetId: '1' }, stub({ '/v1/market/tokens/1/holders': { status: 429, body: {} } }))
    expect(r.result!.isError).toBe(true)
    expect(JSON.stringify(r.result!.content)).toContain('rate limited')
  })
})

describe('POST /mcp', () => {
  // nothing here reaches the database: the pool connects lazily
  const pool = createPool({ connectionString: 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop', max: 1 })
  afterAll(async () => pool.end())
  const config = { origins: ['http://localhost'], domain: 'qwoop.test', genesisHash: '', factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 's', publicApiUrl: 'https://api.qwoop.test' }

  it('answers initialize and tools/list, 202 for a notification, 405 on GET; any site may call it, without cookies', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    try {
      const post = (body: unknown, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/mcp', payload: body as object, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } })
      const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
      expect(init.statusCode).toBe(200)
      expect(init.headers['content-type']).toMatch(/^application\/json/)
      expect(init.json().result.serverInfo.name).toBe('qwoop')
      expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202)
      // no risk service in this app: the scanner's tool is not listed
      expect((await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools.length).toBe(TOOLS.length - 1)
      expect((await app.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(405)
      // a browser tool on another site (the MCP Inspector): allowed, CORS *, never credentials
      const foreign = await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { origin: 'https://inspector.example' })
      expect(foreign.statusCode).toBe(200)
      expect(foreign.headers['access-control-allow-origin']).toBe('*')
      expect(foreign.headers['access-control-allow-credentials']).toBeUndefined()
      const pre = await app.inject({ method: 'OPTIONS', url: '/mcp', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,mcp-protocol-version' } })
      expect(pre.statusCode).toBe(204)
      expect(String(pre.headers['access-control-allow-methods'])).toContain('POST')
      expect(String(pre.headers['access-control-allow-headers'])).toContain('mcp-protocol-version')
      // every other write from another site is still refused
      expect((await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { origin: 'https://inspector.example' } })).statusCode).toBe(403)
    } finally {
      await app.close()
    }
  })
})
