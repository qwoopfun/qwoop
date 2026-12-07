import { describe, expect, it } from 'vitest'
import { countdown, fromLocalInput, launchBody, toLocalInput, whenText } from '../lib/scheduled'

describe('scheduled launches', () => {
  it('counts down in the two biggest units', () => {
    expect(countdown(0)).toBe('now')
    expect(countdown(12_400)).toBe('12s')
    expect(countdown(4 * 60_000 + 9_000)).toBe('4m 09s')
    expect(countdown(2 * 3_600_000 + 5 * 60_000)).toBe('2h 05m')
    expect(countdown(3 * 86_400_000 + 4 * 3_600_000)).toBe('3d 4h')
  })

  it('reads back the datetime-local value it wrote, and refuses anything else', () => {
    const at = Date.UTC(2026, 11, 8, 18, 15)
    expect(fromLocalInput(toLocalInput(at))).toBe(at)
    expect(fromLocalInput('')).toBeNull()
    expect(fromLocalInput('tomorrow')).toBeNull()
    expect(whenText(at).utc).toBe('2026-12-08 18:15 UTC')
  })

  it('builds the same launch body from a schedule as the form does', async () => {
    const b = await launchBody({ name: ' Frog ', ticker: 'frog', url: 'ipfs://bafy', creatorBuy: '0', thesis: '  ', links: {} }, false)
    expect(b).toEqual({ name: 'Frog', unitName: 'FROG', url: 'ipfs://bafy', metadataHash: expect.any(String), creatorBuy: '0', falcon: false })
    const c = await launchBody({ name: 'Frog', ticker: 'FROG', url: 'ipfs://bafy', creatorBuy: '0', thesis: 'slow', links: { x: 'frog' } }, true)
    expect(c).toMatchObject({ thesis: 'slow', links: { x: 'frog' }, falcon: true, metadataHash: b.metadataHash })
  })
})
