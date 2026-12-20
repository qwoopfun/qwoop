import { describe, expect, it } from 'vitest'
import { checksOf, runningParts, worstOf } from '../lib/status'
import type { Status } from '../lib/api'

const OK: Status = { indexedRound: '100', chainRound: '102', lagRounds: 2, heartbeatAgeSeconds: 3, sponsor: { enabled: true, spentTodayMicro: '188000', budgetMicro: '20000000' }, paused: { methods: [], sponsor: false }, tinymanAlarm: false }
const LIVE = { health: 'live' as const, rtt: 19, round: '100' }

describe('/status checks', () => {
  it('reads a healthy answer as all ok', () => {
    const c = checksOf(OK, 120, LIVE)
    expect(c.map((x) => x.health)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok'])
    expect(worstOf(c)).toBe('ok')
    expect(c.find((x) => x.name === 'Network fee sponsor')?.value).toBe('0.19 of 20 ALGO used today')
  })

  it('says the API is down when it does not answer, and claims nothing else', () => {
    const c = checksOf(null, null, LIVE)
    expect(c).toHaveLength(1)
    expect(worstOf(c)).toBe('down')
  })

  it('marks a lagging indexer slow, then down', () => {
    expect(checksOf({ ...OK, lagRounds: 12 }, 100, LIVE).find((x) => x.name === 'Indexer')?.health).toBe('slow')
    expect(checksOf({ ...OK, lagRounds: 90 }, 100, LIVE).find((x) => x.name === 'Indexer')?.health).toBe('down')
  })

  it('says why the indexer is slow when only its heartbeat is late', () => {
    const late = checksOf({ ...OK, lagRounds: 1, heartbeatAgeSeconds: 95 }, 100, LIVE).find((x) => x.name === 'Indexer')
    expect(late).toMatchObject({ health: 'slow', value: '1 block behind · last heartbeat 95 s ago' })
    expect(checksOf(OK, 100, LIVE).find((x) => x.name === 'Indexer')?.value).toBe('2 blocks behind')
  })

  it('draws the heartbeat lines at 30 s, 31 s and 120 s, and reads no heartbeat as fine', () => {
    const at = (b: number | null, lag = 0) => checksOf({ ...OK, lagRounds: lag, heartbeatAgeSeconds: b }, 100, LIVE).find((x) => x.name === 'Indexer')
    expect(at(30)).toMatchObject({ health: 'ok', value: '0 blocks behind' })
    expect(at(31)).toMatchObject({ health: 'slow', value: '0 blocks behind · last heartbeat 31 s ago' })
    expect(at(30.4)).toMatchObject({ health: 'ok' })
    expect(at(121)?.health).toBe('down')
    expect(at(null)).toMatchObject({ health: 'ok', value: '0 blocks behind' })
  })

  it('shows paused methods as down, a sponsor that is off as slow', () => {
    const c = checksOf({ ...OK, paused: { methods: ['buy'], sponsor: true } }, 100, LIVE)
    expect(c.find((x) => x.name === 'Trading')).toMatchObject({ health: 'down', value: 'paused: buy' })
    expect(c.find((x) => x.name === 'Network fee sponsor')?.health).toBe('slow')
    expect(worstOf(c)).toBe('down')
  })

  it('follows the live feed: syncing is slow, paused is down', () => {
    expect(checksOf(OK, 100, { ...LIVE, health: 'syncing' }).find((x) => x.name === 'Live feed')?.health).toBe('slow')
    expect(checksOf(OK, 100, { ...LIVE, health: 'paused' }).find((x) => x.name === 'Live feed')?.health).toBe('down')
  })
})

describe('runningParts', () => {
  const A = '0123456789abcdef0123456789abcdef01234567'
  const B = 'fedcba9876543210fedcba9876543210fedcba98'
  const withApi = (api: unknown) => ({ release: { api } }) as unknown as Status
  it('lists the site, then the API, each as a short link to the public commit', () => {
    expect(runningParts(A, withApi(B))).toEqual([
      { part: 'site', sha: A, short: '0123456', url: `https://github.com/qwoopfun/qwoop/commit/${A}` },
      { part: 'API', sha: B, short: 'fedcba9', url: `https://github.com/qwoopfun/qwoop/commit/${B}` },
    ])
  })
  it('shows what it knows: the site alone, the API alone, or nothing', () => {
    expect(runningParts(A, null).map((r) => r.part)).toEqual(['site'])
    expect(runningParts(A, {} as Status).map((r) => r.part)).toEqual(['site'])
    expect(runningParts(undefined, withApi(B)).map((r) => r.part)).toEqual(['API'])
    expect(runningParts(undefined, null)).toEqual([])
  })
  it('leaves out anything but a full commit id', () => {
    for (const bad of ['', A.slice(0, 7), A.toUpperCase(), `${A}0`, 'javascript:alert(1)', 42, null]) {
      expect(runningParts(undefined, withApi(bad))).toEqual([])
    }
    expect(runningParts('not a sha', null)).toEqual([])
  })
})
