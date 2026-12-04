import { describe, expect, it } from 'vitest'
import { NameService } from '../src/names.js'

const A = 'A'.repeat(58)
const B = 'B'.repeat(58)
const C = 'C'.repeat(58)

function fake(answers: Array<{ status: number; body?: unknown } | 'throw'>) {
  const calls: string[] = []
  const fn = async (url: string) => {
    calls.push(url)
    const a = answers.shift() ?? { status: 404 }
    if (a === 'throw') throw new Error('down')
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body }
  }
  return { fn, calls }
}

describe('NFD names', () => {
  it('is off without an NFD API, and asks nobody', async () => {
    const f = fake([])
    expect((await new NameService(undefined, f.fn).lookup([A])).size).toBe(0)
    expect(f.calls).toHaveLength(0)
  })

  it('keeps verified names, drops what does not look like one, and caches both', async () => {
    const f = fake([{ status: 200, body: { [A]: { name: 'patrick.algo' }, [B]: { name: '<script>.algo' } } }])
    let t = 1_000
    const s = new NameService('https://nfd.test', f.fn, () => t)
    const first = await s.lookup([A, B, A])
    expect(Object.fromEntries([...first].map(([k, v]) => [k, v.name]))).toEqual({ [A]: 'patrick.algo' })
    expect(f.calls[0]).toContain('allowUnverified=false')
    t += 10 * 60_000
    await s.lookup([A, B])
    expect(f.calls).toHaveLength(1)
  })

  it('treats a 404 as nobody having a name', async () => {
    const f = fake([{ status: 404 }])
    const s = new NameService('https://nfd.test', f.fn)
    expect((await s.lookup([C])).size).toBe(0)
  })

  it('serves the stale name when NFD is down, and asks again next time', async () => {
    const f = fake([{ status: 200, body: { [A]: { name: 'qwoop.algo' } } }, 'throw', { status: 500 }])
    let t = 0
    const s = new NameService('https://nfd.test', f.fn, () => t)
    await s.lookup([A])
    t += 2 * 60 * 60_000
    expect((await s.lookup([A])).get(A)?.name).toBe('qwoop.algo')
    expect((await s.lookup([A])).get(A)?.name).toBe('qwoop.algo')
    expect(f.calls).toHaveLength(3)
  })

  it('asks NFD in chunks of 20', async () => {
    const f = fake([{ status: 404 }, { status: 404 }])
    const many = Array.from({ length: 25 }, (_, i) => String.fromCharCode(65 + (i % 26)).repeat(57) + String.fromCharCode(50 + (i % 6)))
    await new NameService('https://nfd.test', f.fn).lookup(many)
    expect(f.calls).toHaveLength(2)
  })
})
