import { describe, expect, it } from 'vitest'
import { Mutex, SideLoop } from '../src/loops.js'

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {}
  const promise = new Promise<void>((res) => (open = res))
  return { promise, open }
}
const flush = () => new Promise((res) => setTimeout(res, 0))

describe('SideLoop', () => {
  it('starts a run on a tick and never waits for it', async () => {
    const g = gate()
    let runs = 0
    const l = new SideLoop('t', 0, async () => {
      runs++
      await g.promise
    })
    expect(l.tick()).toBe(true)
    expect(runs).toBe(1)
    expect(l.busy).toBe(true)
    g.open()
    await flush()
    expect(l.busy).toBe(false)
  })

  it('skips ticks while a run is still going: never overlaps itself', async () => {
    const g = gate()
    let running = 0
    let most = 0
    let runs = 0
    const l = new SideLoop('t', 0, async () => {
      runs++
      running++
      most = Math.max(most, running)
      await g.promise
      running--
    })
    l.tick()
    expect(l.tick()).toBe(false)
    expect(l.tick()).toBe(false)
    expect(l.skipped).toBe(2)
    g.open()
    await flush()
    expect(l.tick()).toBe(true)
    await flush()
    expect(runs).toBe(2)
    expect(most).toBe(1)
  })

  it('keeps its own cadence: no run before everyMs since the last one started', async () => {
    let t = 1_000
    let runs = 0
    const l = new SideLoop('t', 10_000, async () => void runs++, () => t)
    expect(l.tick()).toBe(true)
    await flush()
    t += 8_000
    expect(l.tick()).toBe(false)
    t += 2_000
    expect(l.tick()).toBe(true)
    await flush()
    expect(runs).toBe(2)
    // a skipped tick is not counted as an overlap
    expect(l.skipped).toBe(0)
  })

  it('a failing run is logged and the loop goes on', async () => {
    let runs = 0
    const l = new SideLoop('t', 0, async () => {
      runs++
      throw new Error('boom')
    })
    const error = console.error
    const logged: unknown[][] = []
    console.error = (...a: unknown[]) => void logged.push(a)
    try {
      l.tick()
      await flush()
      l.tick()
      await flush()
    } finally {
      console.error = error
    }
    expect(runs).toBe(2)
    expect(logged[0]).toEqual(['t loop failed:', 'boom'])
  })

  it('reports a run that hangs once, past the limit', async () => {
    let t = 0
    const g = gate()
    const l = new SideLoop('t', 0, () => g.promise, () => t)
    expect(l.stalledFor(1_000)).toBeNull()
    l.tick()
    t = 1_000
    expect(l.stalledFor(1_000)).toBeNull()
    t = 1_500
    expect(l.stalledFor(1_000)).toBe(1_500)
    t = 5_000
    expect(l.stalledFor(1_000)).toBeNull()
    g.open()
    await flush()
    expect(l.stalledFor(1_000)).toBeNull()
  })

  it('stop() waits for the current run and starts no other', async () => {
    const g = gate()
    let runs = 0
    let finished = false
    const l = new SideLoop('t', 0, async () => {
      runs++
      await g.promise
      finished = true
    })
    l.tick()
    const stopping = l.stop()
    expect(l.tick()).toBe(false)
    let stopped = false
    void stopping.then(() => (stopped = true))
    await flush()
    expect(stopped).toBe(false)
    g.open()
    await stopping
    expect(finished).toBe(true)
    expect(runs).toBe(1)
    expect(l.tick()).toBe(false)
  })
})

describe('Mutex', () => {
  it('runs one at a time, first come first served', async () => {
    const lock = new Mutex()
    const order: string[] = []
    const a = gate()
    const first = lock.run(async () => {
      order.push('a start')
      await a.promise
      order.push('a end')
      return 'a'
    })
    const second = lock.run(async () => {
      order.push('b')
      return 'b'
    })
    const third = lock.run(async () => {
      order.push('c')
      return 'c'
    })
    await flush()
    expect(order).toEqual(['a start'])
    a.open()
    expect(await Promise.all([first, second, third])).toEqual(['a', 'b', 'c'])
    expect(order).toEqual(['a start', 'a end', 'b', 'c'])
  })

  it('a failure reaches its caller and frees the lock', async () => {
    const lock = new Mutex()
    await expect(lock.run(async () => Promise.reject(new Error('no')))).rejects.toThrow('no')
    expect(await lock.run(async () => 1)).toBe(1)
  })

  it('works when passed around unbound (main.ts hands out lock.run)', async () => {
    const { run } = new Mutex()
    expect(await run(async () => 'ok')).toBe('ok')
  })
})
