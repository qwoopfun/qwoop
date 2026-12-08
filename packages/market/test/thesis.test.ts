import { describe, expect, it } from 'vitest'
import { THESIS_MAX_CHARS, THESIS_PREFIX, parseThesis, thesisNote } from '../src/thesis.js'

const raw = (s: string): Uint8Array => new TextEncoder().encode(s)

describe('parseThesis', () => {
  it('reads back what thesisNote writes, for every kind', () => {
    for (const k of ['launch', 'window', 'buy', 'exit'] as const) {
      expect(parseThesis(thesisNote(k, 'the team ships every week'))).toEqual({ kind: k, body: 'the team ships every week' })
    }
  })

  it('ignores notes that are not theses', () => {
    expect(parseThesis(new Uint8Array())).toBeNull()
    expect(parseThesis(raw('hello'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX))).toBeNull()
    expect(parseThesis(raw('qwoop/v2:j{"k":"buy","b":"x"}'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX + '{not json'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX + '"just a string"'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX + 'null'))).toBeNull()
    expect(parseThesis(new Uint8Array([...raw(THESIS_PREFIX), 0xff, 0xfe]))).toBeNull()
  })

  it('refuses unknown kinds and bodies that are not text', () => {
    expect(parseThesis(raw(THESIS_PREFIX + '{"k":"sell","b":"x"}'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX + '{"k":"buy","b":42}'))).toBeNull()
    expect(parseThesis(raw(THESIS_PREFIX + '{"k":"buy"}'))).toBeNull()
  })

  it('strips control and direction characters and collapses whitespace', () => {
    expect(parseThesis(thesisNote('buy', '  line one\n\nline\u0007 two‮  '))).toEqual({ kind: 'buy', body: 'line one line two' })
    expect(parseThesis(thesisNote('buy', '​​ \n'))).toBeNull()
  })

  it('counts characters, not bytes, against the limit', () => {
    expect(parseThesis(thesisNote('buy', 'ă'.repeat(THESIS_MAX_CHARS)))?.body).toHaveLength(THESIS_MAX_CHARS)
    expect(parseThesis(thesisNote('buy', 'a'.repeat(THESIS_MAX_CHARS + 1)))).toBeNull()
    // 4-byte characters: the 1 KiB note (Algorand's limit) binds before the character limit
    // (with a few words in front: a thesis of emoji alone is refused as empty since 8 Dec)
    expect(parseThesis(thesisNote('buy', 'to the moon ' + '🚀'.repeat(200)))).not.toBeNull()
    expect(parseThesis(thesisNote('buy', '🚀'.repeat(THESIS_MAX_CHARS)))).toBeNull()
  })

  it('never indexes invitations to private groups', () => {
    for (const link of ['join t.me/pumpgroup', 'telegram.me/x', 'discord.gg/abc', 'discord.com/invite/abc', 'chat.whatsapp.com/xyz']) {
      expect(parseThesis(thesisNote('buy', link))).toBeNull()
    }
    expect(parseThesis(thesisNote('buy', 'docs at qwoop.fun/docs'))).not.toBeNull()
  })

  it('refuses notes past 1 KiB', () => {
    expect(parseThesis(raw(THESIS_PREFIX + JSON.stringify({ k: 'buy', b: 'x', pad: 'y'.repeat(1100) })))).toBeNull()
  })
})
