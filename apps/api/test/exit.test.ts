import { describe, expect, it } from 'vitest'
import { exitOpensAt } from '../src/views.js'

describe('the way out if graduation never comes', () => {
  const filled = new Date('2026-12-20T10:00:00Z')
  const at = Math.floor(filled.getTime() / 1000)

  it('opens 30 days after the trade that filled the curve', () => {
    expect(exitOpensAt('completed', filled)).toBe(at + 30 * 86_400)
  })

  it('does not exist for any other status, or before the completion is indexed', () => {
    for (const s of ['window', 'curve', 'graduated']) expect(exitOpensAt(s, filled)).toBeNull()
    expect(exitOpensAt('completed', null)).toBeNull()
  })
})
