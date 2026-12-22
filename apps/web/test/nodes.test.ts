import { describe, expect, it } from 'vitest'
import { notFound } from '../lib/nodes'

describe('notFound', () => {
  it('is only a 404, however algosdk carries it', () => {
    expect(notFound(Object.assign(new Error('x'), { status: 404 }))).toBe(true)
    expect(notFound(Object.assign(new Error('x'), { response: { status: 404 } }))).toBe(true)
  })
  it('a refused quota or a dropped connection is not "holds none"', () => {
    expect(notFound(Object.assign(new Error('x'), { status: 403, response: { status: 403 } }))).toBe(false)
    expect(notFound(new TypeError('Failed to fetch'))).toBe(false)
    expect(notFound(null)).toBe(false)
  })
})
