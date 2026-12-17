import { type IncomingHttpHeaders, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { nodeClient } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readStartupFacts } from '../src/startup.js'

/**
 * Every algod / indexer request the processes make has a deadline (review 16 Dec, package 2): a node
 * that accepts the connection and never answers used to hang the indexer's main loop (statusAfterBlock)
 * with no alert. A local HTTP server plays the stalled node.
 */
let server: Server
let url = ''
let seen: IncomingHttpHeaders[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers)
    if (req.url?.startsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return
    }
    if (req.url?.startsWith('/v2/applications/')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"application does not exist"}')
      return
    }
    // /v2/status, /v2/status/wait-for-block-after/..., anything else: the stalled node never answers
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
})

const algodOf = (o: { token?: string; timeoutMs?: number; waitTimeoutMs?: number; signal?: AbortSignal } = {}) => {
  const u = new URL(url)
  return new algosdk.Algodv2(
    nodeClient('X-Algo-API-Token', o.token ?? '', `${u.protocol}//${u.hostname}`, u.port, {
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.waitTimeoutMs !== undefined ? { waitTimeoutMs: o.waitTimeoutMs } : {}),
      ...(o.signal !== undefined ? { signal: o.signal } : {}),
    }),
    url,
  )
}

describe('node client deadlines', () => {
  it('a request to a node that never answers fails at the deadline instead of hanging', async () => {
    const t0 = Date.now()
    await expect(algodOf({ timeoutMs: 200 }).status().do()).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('statusAfterBlock gets the wait deadline, and a per-request timeoutMs wins', async () => {
    const algod = algodOf({ timeoutMs: 60_000, waitTimeoutMs: 200 })
    const t0 = Date.now()
    await expect(algod.statusAfterBlock(10).do()).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(Date.now() - t0).toBeLessThan(5_000)
    const t1 = Date.now()
    await expect(algodOf({ timeoutMs: 60_000, waitTimeoutMs: 60_000 }).statusAfterBlock(10).do(undefined, { timeoutMs: 200 })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(Date.now() - t1).toBeLessThan(5_000)
  })

  it('a stop signal passed to the request aborts the wait at once (SIGTERM)', async () => {
    const halt = new AbortController()
    const p = algodOf({ timeoutMs: 60_000, waitTimeoutMs: 60_000 }).statusAfterBlock(10).do(undefined, { signal: halt.signal })
    setTimeout(() => halt.abort(), 50)
    const t0 = Date.now()
    await expect(p).rejects.toBeDefined()
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('keeps algosdk token handling: the header only with a token, the 404 status on the error', async () => {
    seen = []
    await algodOf({ token: 'tok' }).healthCheck().do()
    await algodOf().healthCheck().do()
    expect(seen[0]?.['x-algo-api-token']).toBe('tok')
    expect(seen[1]?.['x-algo-api-token']).toBeUndefined()
    const e = await algodOf().getApplicationByID(1).do().then(() => null, (x: unknown) => x as { response?: { status?: number }; message?: string })
    expect(e?.response?.status).toBe(404)
    expect(e?.message).toContain('Received status 404')
  })
})

describe('indexer start: node reads are retried', () => {
  it('readStartupFacts with retry survives a 503 and a 429 from the node (Railway redeploy)', async () => {
    let calls = 0
    const busy = (status: number) => Object.assign(new Error(`Network request error. Received status ${status}`), { response: { status } })
    const algod = {
      getTransactionParams: () => ({
        do: async () => {
          calls++
          if (calls === 1) throw busy(503)
          if (calls === 2) throw busy(429)
          return { genesisHash: new Uint8Array(32) }
        },
      }),
      getApplicationByID: () => ({ do: async () => ({ params: { approvalProgram: new Uint8Array([1]) } }) }),
    }
    const facts = await readStartupFacts(algod as never, { factoryAppIds: [1n], tinymanAppId: 2n, known: [], retry: { sleep: async () => {} } })
    expect(calls).toBe(3)
    expect(facts.tinymanExists).toBe(true)
  })

  it('a 404 is still an answer, not retried: the app is missing', async () => {
    let calls = 0
    const algod = {
      getTransactionParams: () => ({ do: async () => ({ genesisHash: new Uint8Array(32) }) }),
      getApplicationByID: () => ({
        do: async () => {
          calls++
          throw Object.assign(new Error('Received status 404'), { response: { status: 404 } })
        },
      }),
    }
    const facts = await readStartupFacts(algod as never, { factoryAppIds: [], tinymanAppId: 2n, known: [], retry: { sleep: async () => {} } })
    expect(calls).toBe(1)
    expect(facts.tinymanExists).toBe(false)
  })
})
