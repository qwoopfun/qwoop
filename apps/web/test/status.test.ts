import { describe, expect, it } from 'vitest'
import { checksOf, worstOf } from '../lib/status'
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
