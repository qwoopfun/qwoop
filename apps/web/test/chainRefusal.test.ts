import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChainUnreadable, chainRefusal, readRound } from '../lib/chain'
import { GroupRefused } from '../lib/refused'

afterEach(() => vi.unstubAllGlobals())
const fail = async (r: () => Promise<Response>) => {
  vi.stubGlobal('fetch', r)
  return chainRefusal(await readRound('mainnet').catch((e: unknown) => e), 'the price') as Error
}

describe('a node that does not answer before a signature', () => {
  it('403: it says the network is refused and what helps, not "in a moment"', async () => {
    const e = await fail(async () => new Response('Daily free API quota exceeded', { status: 403 }))
    expect(e).toBeInstanceOf(GroupRefused)
    expect(e.message).toMatch(/refusing your network.*the price could not be checked\. Nothing was sent\. Use another network/)
    expect(e.message).not.toContain('in a moment')
  })
  it('anything else is a moment: a rate limit, a dead node, no connection', async () => {
    for (const r of [async () => new Response('', { status: 429 }), async () => new Response('', { status: 502 }), async () => Promise.reject(new TypeError('Failed to fetch'))]) {
      const e = await fail(r)
      expect(e).toBeInstanceOf(GroupRefused)
      expect(e.message).toBe('The price could not be read from the chain to check this. Nothing was sent; try again in a moment.')
    }
  })
  it('another error passes through as it is', () => {
    const own = new GroupRefused('no pool')
    expect(chainRefusal(own, 'the price')).toBe(own)
    expect(chainRefusal(new ChainUnreadable('x'), 'the lock')).toBeInstanceOf(GroupRefused)
  })
})
