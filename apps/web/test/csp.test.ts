import { describe, expect, it } from 'vitest'
import { buildCsp, newNonce } from '../lib/csp'

const directive = (csp: string, name: string) => csp.split('; ').find((d) => d.startsWith(name + ' ')) ?? ''

describe('csp', () => {
  it('runs only scripts with the nonce, never inline ones', () => {
    const nonce = newNonce()
    const csp = buildCsp({ nonce, api: 'https://api.qwoop.fun/' })
    const script = directive(csp, 'script-src')
    expect(script).toContain(`'nonce-${nonce}'`)
    expect(script).toContain("'strict-dynamic'")
    expect(script).not.toContain('unsafe-inline')
    expect(script).not.toContain('unsafe-eval')
    expect(directive(csp, 'connect-src')).toContain('https://api.qwoop.fun wss://api.qwoop.fun')
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("object-src 'none'")
  })

  it('allows eval only under next dev', () => {
    expect(directive(buildCsp({ nonce: newNonce(), dev: true }), 'script-src')).toContain("'unsafe-eval'")
  })

  it('makes a new nonce of 128 random bits every time', () => {
    const a = newNonce()
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/)
    expect(newNonce()).not.toBe(a)
  })

  it('refuses a nonce that could break out of the header', () => {
    expect(() => buildCsp({ nonce: "x'; script-src *" })).toThrow()
    expect(() => buildCsp({ nonce: 'short' })).toThrow()
  })
})
