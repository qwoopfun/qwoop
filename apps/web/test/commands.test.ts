import { describe, expect, it } from 'vitest'
import { ACTIONS, PAGES, assetIdOf, rank, scoreOf } from '../lib/commands'

describe('rank', () => {
  it('lists everything for an empty query, pages first', () => {
    const all = rank('')
    expect(all).toHaveLength(PAGES.length + ACTIONS.length)
    expect(all[0]?.id).toBe('home')
  })
  it('puts a label that starts with the query first', () => {
    expect(rank('sta')[0]?.id).toBe('stats')
    expect(rank('stat').map((c) => c.id)).toContain('status')
  })
  it('finds a page by its other words', () => {
    expect(rank('treasury')[0]?.id).toBe('transparency')
    expect(rank('governance')[0]?.id).toBe('vote')
    expect(rank('portfolio')[0]?.id).toBe('me')
  })
  it('finds by several words, accents ignored', () => {
    expect(rank('gov poll')[0]?.id).toBe('vote')
    expect(scoreOf(PAGES[0]!, 'hóme')).toBeGreaterThan(0)
  })
  it('returns nothing for nonsense', () => {
    expect(rank('zzqx')).toHaveLength(0)
  })
})

describe('assetIdOf', () => {
  it('reads a bare asset id', () => {
    expect(assetIdOf(' 3802719869 ')).toBe('3802719869')
    expect(assetIdOf('38')).toBeNull()
    expect(assetIdOf('qwoop')).toBeNull()
  })
})
