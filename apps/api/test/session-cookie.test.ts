import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { describe, expect, it } from 'vitest'
import { clearSessionCookie, setSessionCookie } from '../src/session.js'

// The cookie moved from ".qwoop.fun" to the API host only (16 Dec 2026): every sign-in and sign-out
// also clears the old domain-wide copy, so a browser cannot keep a session the user signed out of.
async function headers(route: 'set' | 'clear', legacy?: string): Promise<string[]> {
  const app = Fastify()
  await app.register(cookie)
  const c = { secureCookies: true, ...(legacy !== undefined ? { legacyCookieDomain: legacy } : {}) }
  app.get('/', async (_req, reply) => {
    if (route === 'set') setSessionCookie(reply, c, 'tok', new Date(Date.now() + 60_000))
    else clearSessionCookie(reply, c)
    return 'ok'
  })
  const r = await app.inject({ method: 'GET', url: '/' })
  await app.close()
  const h = r.headers['set-cookie']
  return h === undefined ? [] : Array.isArray(h) ? h : [h]
}

describe('session cookie on the API host only', () => {
  it('sets a host-only cookie and clears the legacy domain copy at sign-in', async () => {
    const h = await headers('set', '.qwoop.fun')
    expect(h).toHaveLength(2)
    expect(h.some((x) => x.startsWith('qwoop_session=tok') && !/domain=/i.test(x))).toBe(true)
    expect(h.some((x) => /^qwoop_session=;/.test(x) && /domain=\.qwoop\.fun/i.test(x))).toBe(true)
  })
  it('clears both copies at sign-out', async () => {
    const h = await headers('clear', '.qwoop.fun')
    expect(h).toHaveLength(2)
    expect(h.every((x) => /^qwoop_session=;/.test(x))).toBe(true)
  })
  it('sends one cookie when no legacy domain is configured', async () => {
    expect(await headers('set')).toHaveLength(1)
  })
})
