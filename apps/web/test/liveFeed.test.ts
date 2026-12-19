import { describe, expect, it } from 'vitest'
import { healthOf } from '../lib/liveFeed'

// the feed's honest state (D3): a block in the last 6 s is live, up to 15 s syncing, beyond that paused
describe('healthOf', () => {
  const now = 1_000_000
  it('is live with an open socket and a fresh block', () => {
    expect(healthOf({ open: true, roundAt: now - 2_800 }, now)).toBe('live')
    expect(healthOf({ open: true, roundAt: now - 6_000 }, now)).toBe('live')
  })
  it('is syncing once blocks are late, or while the socket is down but the data is recent', () => {
    expect(healthOf({ open: true, roundAt: now - 6_001 }, now)).toBe('syncing')
    expect(healthOf({ open: false, roundAt: now - 3_000 }, now)).toBe('syncing')
    expect(healthOf({ open: true, roundAt: now - 15_000 }, now)).toBe('syncing')
  })
  it('is paused after 15 s without a block, open socket or not', () => {
    expect(healthOf({ open: true, roundAt: now - 15_001 }, now)).toBe('paused')
    expect(healthOf({ open: false, roundAt: now - 60_000 }, now)).toBe('paused')
  })
  it('waits for the first block from the start: syncing at first, paused once 15 s passed without one', () => {
    expect(healthOf({ open: false, roundAt: null, startedAt: now - 200 }, now)).toBe('syncing')
    expect(healthOf({ open: true, roundAt: null, startedAt: now - 3_000 }, now)).toBe('syncing')
    expect(healthOf({ open: false, roundAt: null, startedAt: now - 20_000 }, now)).toBe('paused')
  })
})
