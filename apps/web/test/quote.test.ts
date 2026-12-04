import { describe, expect, it } from 'vitest'
import { ApiError, quoteErrorText } from '../lib/api'

describe('quoteErrorText', () => {
  it('says why a quote did not arrive', () => {
    expect(quoteErrorText(new ApiError(503, 'pool_unknown', 'x'))).toBe('The Qwoop API is not answering (error 503).')
    expect(quoteErrorText(new ApiError(429, 'rate_limited', 'x'))).toMatch(/Too many requests/)
    expect(quoteErrorText(new ApiError(409, 'graduating', 'The curve is complete.'))).toBe('The curve is complete.')
    expect(quoteErrorText(new DOMException('slow', 'TimeoutError'))).toBe('The quote took too long.')
    expect(quoteErrorText(new TypeError('Failed to fetch'))).toBe("Can't reach the Qwoop API.")
    expect(quoteErrorText(new Error('empty_quote'))).toBe('The quote came back empty.')
  })
})
