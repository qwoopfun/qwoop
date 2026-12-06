import { describe, expect, it } from 'vitest'
import { sized } from '../lib/image'

describe('sized', () => {
  it('asks the API for a small copy that covers a 2x screen', () => {
    expect(sized('https://api.qwoop.fun/v1/img/bafyabc', 26)).toBe('https://api.qwoop.fun/v1/img/bafyabc?s=64')
    expect(sized('https://api.qwoop.fun/v1/market/logo/31566704', 48)).toBe('https://api.qwoop.fun/v1/market/logo/31566704?s=128')
  })
  it('keeps the full copy for big images, other hosts and URLs with a query', () => {
    expect(sized('https://api.qwoop.fun/v1/img/bafyabc', 96)).toBe('https://api.qwoop.fun/v1/img/bafyabc')
    expect(sized('https://api.qwoop.fun/v1/img/bafyabc', '100%')).toBe('https://api.qwoop.fun/v1/img/bafyabc')
    expect(sized('/demo/qwoop.webp', 26)).toBe('/demo/qwoop.webp')
    expect(sized('https://api.qwoop.fun/v1/img/bafyabc?format=png', 26)).toBe('https://api.qwoop.fun/v1/img/bafyabc?format=png')
  })
})
