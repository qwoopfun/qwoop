import { describe, expect, it } from 'vitest'
import { parsePause } from '../src/pause.js'
import { TX_METHODS } from '../src/routes/tx.js'

describe('QWOOP_PAUSE', () => {
  it('pauses nothing when unset or empty', () => {
    for (const raw of [undefined, '', ' , ']) {
      const p = parsePause(raw)
      expect(p.methods.size).toBe(0)
      expect(p.sponsor).toBe(false)
    }
  })

  it('"all" (or "1") pauses every method and the sponsor', () => {
    for (const raw of ['all', '1']) {
      const p = parsePause(raw)
      expect([...p.methods].sort()).toEqual([...TX_METHODS].sort())
      expect(p.sponsor).toBe(true)
    }
  })

  it('pauses only the methods listed, and the sponsor only when asked', () => {
    const p = parsePause(' buy, sell ,launch')
    expect([...p.methods].sort()).toEqual(['buy', 'launch', 'sell'])
    expect(p.sponsor).toBe(false)
    expect(parsePause('sponsor')).toEqual({ methods: new Set(), sponsor: true })
  })

  it('refuses an unknown word, so a typo cannot leave the API running unpaused', () => {
    expect(() => parsePause('buy,sel')).toThrow(/unknown "sel"/)
    expect(() => parsePause('ALL')).toThrow(/unknown/)
  })
})
