import { windowClaimHold } from '@qwoop/market'
import { describe, expect, it } from 'vitest'

describe('windowClaimHold', () => {
  it('holds $QWOOP Window claims until the date, then lets them through', () => {
    const before = Date.parse('2026-12-07T00:00:00Z')
    const after = Date.parse('2026-12-10T16:00:01Z')
    expect(windowClaimHold(3802288143n, 0n, before)?.toISOString()).toBe('2026-12-10T16:00:00.000Z')
    expect(windowClaimHold(3802288143n, 0n, after)).toBeNull()
  })
  it('never holds another launch', () => {
    expect(windowClaimHold(3802288143n, 1n, Date.parse('2026-12-07T00:00:00Z'))).toBeNull()
    expect(windowClaimHold(1n, 0n, Date.parse('2026-12-07T00:00:00Z'))).toBeNull()
  })
})
