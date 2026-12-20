import { describe, expect, it } from 'vitest'
import { type Alert, opsWatch, telegramAlert } from '../src/ops.js'

const collect = () => {
  const got: Alert[] = []
  return { got, sink: (a: Alert) => void got.push(a) }
}

describe('the API watch', () => {
  it('speaks up on a burst of server errors, by route pattern, once per window', () => {
    const { got, sink } = collect()
    const w = opsWatch(sink, [])
    const t0 = 1_000_000_000
    for (let i = 0; i < 100; i++) w.answer(t0 + i, 'GET', '/v1/launches', 200)
    for (let i = 0; i < 9; i++) w.answer(t0 + i, 'GET', i % 3 === 0 ? null : '/v1/launches/:launchId/trades', 502)
    w.check(t0 + 1_000)
    expect(got.map((a) => a.kind)).toEqual(['api_5xx_burst'])
    expect(got[0]?.message).toMatch(/^9 server errors in 109 answers/)
    expect(got[0]?.top).toEqual(['/v1/launches/:launchId/trades 6', '(no route) 3'])
    w.check(t0 + 60_000)
    expect(got).toHaveLength(1)
  })

  it('needs the share in heavy traffic, but not past errorsAlways; forgets what left the window', () => {
    const { got, sink } = collect()
    const t0 = 2_000_000_000
    const w = opsWatch(sink, [])
    for (let i = 0; i < 1_000; i++) w.answer(t0, 'GET', '/v1/stats', 200)
    for (let i = 0; i < 24; i++) w.answer(t0, 'GET', '/v1/stats', 500)
    w.check(t0 + 1)
    expect(got).toHaveLength(0) // 24 of 1,024 is under 5% and under 25
    w.answer(t0, 'GET', '/v1/stats', 500)
    w.check(t0 + 2)
    expect(got.map((a) => a.kind)).toEqual(['api_5xx_burst'])
    const w2 = opsWatch(sink, [])
    for (let i = 0; i < 30; i++) w2.answer(t0, 'GET', '/v1/stats', 500)
    w2.check(t0 + 6 * 60_000)
    expect(got).toHaveLength(1)
  })

  it('does not count 404s, 429s or other 4xx as server errors, however many', () => {
    const { got, sink } = collect()
    const w = opsWatch(sink, [])
    const t0 = 2_500_000_000
    for (let i = 0; i < 20_000; i++) w.answer(t0, 'GET', i % 2 ? null : '/v1/launches', i % 2 ? 404 : 429)
    for (let i = 0; i < 8; i++) w.answer(t0, 'POST', '/v1/launches/:launchId/tx', 503)
    w.check(t0 + 1)
    expect(got).toHaveLength(0) // 8 of 20,008 is under 5%
    for (let i = 0; i < 17; i++) w.answer(t0, 'POST', '/v1/launches/:launchId/tx', 503)
    w.check(t0 + 2)
    expect(got[0]?.top).toEqual(['/v1/launches/:launchId/tx 25'])
  })

  it('flags refused sign-ins over half an hour, only 401s and only when most attempts fail', () => {
    const { got, sink } = collect()
    const w = opsWatch(sink, [])
    const t0 = 3_000_000_000
    for (let i = 0; i < 4; i++) w.answer(t0 + i * 5 * 60_000, 'POST', '/v1/auth/verify', 401)
    for (let i = 0; i < 20; i++) w.answer(t0, 'POST', '/v1/auth/verify', 400)
    for (let i = 0; i < 20; i++) w.answer(t0, 'POST', '/v1/auth/nonce', 401)
    w.check(t0 + 20 * 60_000)
    expect(got).toHaveLength(0) // 4 refused (a 400 is not a sign-in answered)
    const w2 = opsWatch(sink, [])
    for (let i = 0; i < 5; i++) w2.answer(t0 + i * 5 * 60_000, 'POST', '/v1/auth/verify', 401)
    w2.answer(t0, 'POST', '/v1/auth/verify', 200)
    w2.check(t0 + 21 * 60_000)
    expect(got.map((a) => a.kind)).toEqual(['sign_in_refusals'])
    expect(got[0]?.message).toMatch(/^5 of 6 wallet sign-ins refused/)
  })

  it('flags each pool on its own, only after requests wait on several samples in a row', () => {
    const { got, sink } = collect()
    const main = { waitingCount: 0, totalCount: 6, idleCount: 0 }
    const pub = { waitingCount: 0, totalCount: 2, idleCount: 0 }
    const w = opsWatch(sink, [{ name: 'main', pool: main }, { name: 'public', pool: pub }])
    const t0 = 4_000_000_000
    main.waitingCount = 3
    for (let i = 0; i < 3; i++) w.sample(t0 + i * 15_000)
    main.waitingCount = 0
    w.sample(t0 + 45_000) // the run breaks
    main.waitingCount = 2
    pub.waitingCount = 1
    for (let i = 0; i < 3; i++) w.sample(t0 + 60_000 + i * 15_000)
    expect(got).toHaveLength(0)
    w.sample(t0 + 120_000)
    expect(got.map((a) => a.kind)).toEqual(['db_pool_wait:main', 'db_pool_wait:public'])
    expect(got[0]).toMatchObject({ pool: 'main', waiting: 2, total: 6 })
  })
})

describe('the Telegram sink', () => {
  it('sends a kind once per repeat window and never throws on a failed send', async () => {
    const calls: string[] = []
    let t = 0
    const sink = telegramAlert({
      token: 'test-token',
      chatId: '1',
      now: () => t,
      fetch: (async (_url: string, init: { body: string }) => {
        calls.push(JSON.parse(init.body).text as string)
        throw new Error('network down')
      }) as unknown as typeof fetch,
    })
    const quiet = console.error
    console.error = () => {}
    try {
      sink({ kind: 'api_5xx_burst', message: 'one' })
      t = 60_000
      sink({ kind: 'api_5xx_burst', message: 'two' })
      t = 11 * 60_000
      sink({ kind: 'api_5xx_burst', message: 'three' })
      await new Promise((r) => setTimeout(r, 10))
    } finally {
      console.error = quiet
    }
    expect(calls).toEqual(['Qwoop API alert: api_5xx_burst\none', 'Qwoop API alert: api_5xx_burst\nthree'])
  })
})
