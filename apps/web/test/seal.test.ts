import { describe, expect, it } from 'vitest'
import { sealOf } from '../lib/seal'

describe('sealOf', () => {
  it('gives the same token the same seal', () => {
    expect(sealOf([210, 250], 'QWOOP')).toEqual(sealOf([210, 250], 'qwoop'))
  })
  it('never paints both strokes one colour, and turns in 45° steps', () => {
    for (let i = 0; i < 400; i++) {
      const s = sealOf([i % 360, (i * 7) % 360], `T${i}`)
      expect(s.a).not.toBe(s.b)
      expect([0, 45, 90, 135]).toContain(s.turn)
    }
  })
  it('spreads tokens over every kind of figure', () => {
    const kinds = new Set(Array.from({ length: 200 }, (_, i) => sealOf([i, i * 3], `TK${i}`).kind))
    expect(kinds.size).toBe(4)
  })
})
