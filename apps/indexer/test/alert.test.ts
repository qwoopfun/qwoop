import { afterEach, describe, expect, it, vi } from 'vitest'
import { alertSinkFromEnv, consoleAlert, telegramAlert } from '../src/alert.js'

describe('telegram alerts', () => {
  afterEach(() => vi.restoreAllMocks())

  it('sends each alert to the chat, logs it, and holds repeats of the same kind', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const calls: { url: string; body: { chat_id: string; text: string } }[] = []
    let t = 0
    const sink = telegramAlert({
      token: 'T',
      chatId: '-100',
      now: () => t,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(init.body as string) })
        return new Response('{}')
      }) as unknown as typeof fetch,
    })
    sink({ kind: 'keeper_job_failed', message: 'graduate 1/#2 failed 5 times', attempts: 5 })
    sink({ kind: 'keeper_job_failed', message: 'again' })
    t = 10 * 60_000
    sink({ kind: 'keeper_job_failed', message: 'later' })
    sink({ kind: 'pool_drain', message: 'pool X fell 3%', dropBps: 300n })
    await new Promise((r) => setTimeout(r, 0))
    expect(calls.map((c) => c.body.text.split('\n')[1])).toEqual(['graduate 1/#2 failed 5 times', 'later', 'pool X fell 3%'])
    expect(calls[0]!.url).toBe('https://api.telegram.org/botT/sendMessage')
    expect(calls[0]!.body.chat_id).toBe('-100')
    expect(calls[2]!.body.text).toContain('"dropBps":"300"')
    expect(err.mock.calls.filter((c) => String(c[0]).includes('"level":"alert"'))).toHaveLength(4)
  })

  it('stops at the hourly cap, and a failed send only logs a warning', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    let n = 0
    const sink = telegramAlert({
      token: 'T',
      chatId: '1',
      perHour: 2,
      fetch: (async () => {
        n++
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })
    for (const k of ['a', 'b', 'c', 'd']) sink({ kind: k, message: k })
    await new Promise((r) => setTimeout(r, 0))
    expect(n).toBe(2)
    expect(err.mock.calls.some((c) => String(c[0]).includes('telegram alert not sent'))).toBe(true)
  })

  it('reads its settings from the environment: both, or neither', () => {
    expect(alertSinkFromEnv({})).toBe(consoleAlert)
    expect(alertSinkFromEnv({ QWOOP_ALERT_TG_TOKEN: 'T', QWOOP_ALERT_TG_CHAT: '1' })).not.toBe(consoleAlert)
  })

  it('only one of the pair set is a warning and the log, never a refusal to start', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(alertSinkFromEnv({ QWOOP_ALERT_TG_TOKEN: 'secret-token' })).toBe(consoleAlert)
    expect(alertSinkFromEnv({ QWOOP_ALERT_TG_CHAT: '1', QWOOP_ALERT_TG_TOKEN: ' ' })).toBe(consoleAlert)
    const warnings = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"level":"warn"'))
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('only QWOOP_ALERT_TG_TOKEN is set')
    expect(warnings[1]).toContain('only QWOOP_ALERT_TG_CHAT is set')
    // the token itself is never written to the log
    expect(warnings.join('\n')).not.toContain('secret-token')
  })
})
