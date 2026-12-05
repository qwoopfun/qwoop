import { describe, expect, it } from 'vitest'
import { readCapped } from '../src/images.js'

/** A response whose body arrives in chunks and never says its length (chunked transfer). */
function chunked(chunks: number[]) {
  let pulled = 0
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pulled === chunks.length) return c.close()
      c.enqueue(new Uint8Array(chunks[pulled]!).fill(pulled + 1))
      pulled++
    },
    cancel() {
      cancelled = true
    },
  })
  return { res: new Response(body), pulled: () => pulled, cancelled: () => cancelled }
}

describe('readCapped', () => {
  it('reads a body up to the cap, in order', async () => {
    const b = await readCapped(chunked([3, 2]).res, 5)
    expect(Array.from(b!)).toEqual([1, 1, 1, 2, 2])
  })

  it('stops at the first chunk past the cap and cancels the rest', async () => {
    const c = chunked([4, 4, 4, 4, 4])
    expect(await readCapped(c.res, 6)).toBeNull()
    expect(c.pulled()).toBeLessThanOrEqual(3)
    expect(c.cancelled()).toBe(true)
  })

  it('an empty body is zero bytes', async () => {
    expect((await readCapped(new Response(null), 10))!.length).toBe(0)
  })
})
