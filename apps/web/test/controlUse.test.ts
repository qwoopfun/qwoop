import { describe, expect, it } from 'vitest'
import type { AssetUsed } from '@/lib/api'
import { useLines } from '@/lib/controlUse'

const u = (o: Partial<AssetUsed>): AssetUsed => ({ complete: true, readAt: null, freezes: 0, unfreezes: 0, clawbacks: 0, byContract: { freezes: 0, unfreezes: 0, clawbacks: 0 }, clawedBack: '0', walletsFrozen: 0, walletsFrozenNow: 0, first: null, last: null, ...o })
const a = { decimals: 6, unit: 'USDC', defaultFrozen: false }

describe('useLines', () => {
  it('says nothing while it is read, or for an asset that never had the addresses', () => {
    expect(useLines(null, a)).toEqual([])
    expect(useLines(undefined, a)).toEqual([])
    expect(useLines(u({ complete: false, freezes: 9 }), a)).toEqual([])
  })
  it('says it plainly, by whom, and how many are frozen now', () => {
    expect(useLines(u({}), a)).toEqual(['Never used: no wallet has been frozen and no tokens have been taken back.'])
    // the register is read every few hours: it says as of when
    expect(useLines(u({ readAt: '2026-12-22T10:05:00Z' }), a)[0]).toBe('Never used as of 22 Dec, 10:05 UTC: no wallet has been frozen and no tokens have been taken back.')
    expect(useLines(u({ freezes: 3, unfreezes: 1, walletsFrozen: 3, walletsFrozenNow: 2, last: '2025-11-01T00:00:00Z' }), a)).toEqual(['Its freeze address has frozen 3 wallets so far; 2 remain frozen.', 'Last used 1 Nov 2025. The chain shows what was done, not why.'])
    expect(useLines(u({ freezes: 9, byContract: { freezes: 9, unfreezes: 0, clawbacks: 0 }, walletsFrozen: 1, walletsFrozenNow: 1 }), a)[0]).toBe('A contract has frozen 1 wallet so far; it remains frozen.')
    expect(useLines(u({ clawbacks: 2, clawedBack: '5000000' }), a)[0]).toBe('Its clawback address has taken tokens back 2 times, totaling 5 USDC.')
  })
  it('tells an asset whose wallets start frozen apart', () => {
    expect(useLines(u({ unfreezes: 976 }), { ...a, defaultFrozen: true })[0]).toBe('Every wallet starts frozen until its freeze address unfreezes it. That has happened 976 times.')
  })
})
