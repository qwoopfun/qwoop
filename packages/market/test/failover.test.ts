import { describe, expect, it } from 'vitest'
import { type NodeHttpClient, type NodeHttpResponse, failoverNodeClient } from '../src/node.js'

const ok = (who: string): NodeHttpResponse => ({ body: new TextEncoder().encode(who), status: 200, headers: {} })
const fail = (status?: number) => Object.assign(new Error(`failed ${status ?? 'no answer'}`), status === undefined ? {} : { response: { status, body: new Uint8Array(), headers: {} } })

/** A node that answers or fails as `script` says, and records what it was asked. */
function node(name: string, script: () => NodeHttpResponse | Error): NodeHttpClient & { asked: string[] } {
  const asked: string[] = []
  const go = async (m: string, p: string) => {
    asked.push(`${m} ${p}`)
    const r = script()
    if (r instanceof Error) throw r
    return r
  }
  return {
    asked,
    get: (p) => go('GET', p),
    post: (p) => go('POST', p),
    delete: (p) => go('DELETE', p),
  }
}
const who = (r: NodeHttpResponse) => new TextDecoder().decode(r.body)

describe('failoverNodeClient', () => {
  it('asks the fallback when the primary is rate limited, then keeps asking it first for the cool-down', async () => {
    let t = 0
    let primaryDown = true
    const seen: unknown[] = []
    const a = node('a', () => (primaryDown ? fail(429) : ok('a')))
    const b = node('b', () => ok('b'))
    const c = failoverNodeClient(a, b, { coolMs: 30_000, now: () => t, onFailover: (e) => seen.push(e) })
    expect(who(await c.get('/v2/status'))).toBe('b')
    expect(seen).toHaveLength(1)
    primaryDown = false
    t = 10_000
    expect(who(await c.get('/v2/status'))).toBe('b')
    expect(a.asked).toHaveLength(1)
    t = 31_000
    expect(who(await c.get('/v2/status'))).toBe('a')
  })

  it('falls over on no answer and on a 5xx, never on a 4xx', async () => {
    for (const [err, over] of [[fail(), true], [fail(503), true], [fail(404), false], [fail(400), false]] as const) {
      const c = failoverNodeClient(node('a', () => err), node('b', () => ok('b')))
      if (over) expect(who(await c.get('/v2/accounts/X'))).toBe('b')
      else await expect(c.get('/v2/accounts/X')).rejects.toBe(err)
    }
  })

  it('keeps a sent transaction and a pending status on the primary', async () => {
    const a = node('a', () => fail(503))
    const b = node('b', () => ok('b'))
    const c = failoverNodeClient(a, b)
    await expect(c.post('/v2/transactions', new Uint8Array())).rejects.toThrow('503')
    await expect(c.post('v2/transactions/async', new Uint8Array())).rejects.toThrow('503')
    await expect(c.get('/v2/transactions/pending/ABC')).rejects.toThrow('503')
    expect(b.asked).toEqual([])
    // a simulation is a read: it may go to the fallback
    expect(who(await c.post('/v2/transactions/simulate', new Uint8Array()))).toBe('b')
  })

  it('does not retry a request the caller cancelled', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const b = node('b', () => ok('b'))
    const c = failoverNodeClient(node('a', () => fail()), b)
    await expect(c.get('/v2/status', undefined, undefined, { signal: ctrl.signal })).rejects.toThrow()
    expect(b.asked).toEqual([])
  })
})
