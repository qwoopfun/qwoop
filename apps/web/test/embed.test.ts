import { describe, expect, it } from 'vitest'
import { assetIn } from '../components/EmbedBuilder'
import { changeText } from '../components/ControlHistory'
import { type EmbedData, controlLine, embedCsp, embedHtml, embedOptions, embedSnippet } from '../lib/embed'

const d: EmbedData = { assetId: '246516580', name: 'Meld Gold (g)', unitName: 'GOLD$', price: 1_000, change24hBps: 1_000, usdcChangeBps: 1_000, algoUsd: 0.1, liquidityAlgo: 126_922, volume24hAlgo: 15_969, qwoop: false, week: [99, 100, 98], control: { manager: true, freeze: true, clawback: true, lastChange: null }, logo: 'https://api.qwoop.fun/v1/market/logo/246516580?s=128' }
const o = embedOptions(new URLSearchParams(''))

describe('the embed card', () => {
  it('has no script, no form and no frame, and its only links leave to qwoop.fun in a new tab', () => {
    const h = embedHtml(d, embedOptions(new URLSearchParams('ref=abcdefg2')))
    expect(h).not.toMatch(/<script|<form|<iframe|javascript:|\son\w+=/i)
    const links = [...h.matchAll(/<a [^>]*href="([^"]+)"([^>]*)>/g)]
    expect(links.length).toBeGreaterThan(0)
    for (const [, href, rest] of links) {
      expect(href).toBe('https://qwoop.fun/m/246516580?ref=abcdefg2')
      expect(rest).toContain('target="_blank" rel="noopener"')
    }
    expect(embedCsp('https://api.qwoop.fun')).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src https://api.qwoop.fun; base-uri 'none'; form-action 'none'; frame-ancestors *")
  })
  it('a token cannot write HTML into it through its name, ticker or logo', () => {
    const evil = `"><img src=x onerror=alert(1)>'`
    for (const view of ['card', 'line'] as const) {
      const h = embedHtml({ ...d, name: evil, unitName: evil, logo: `https://x/${evil}` }, { ...o, view })
      expect(h).not.toContain('<img src=x')
      expect(h).not.toContain(evil)
      expect(h).toContain('&#60;img src=x')
    }
  })
  it('shows dollars with the change in dollars: a token that only moved against ALGO reads 0.0%', () => {
    const h = embedHtml(d, o)
    expect(h).toContain('$100')
    expect(h).toContain('0.0%')
    expect(embedHtml({ ...d, algoUsd: null }, o)).toContain('1,000 ALGO')
  })
  it('takes only the options it knows; a code that is not one is dropped', () => {
    expect(embedOptions(new URLSearchParams('theme=light&view=line&ref=ABCDEFG2'))).toEqual({ theme: 'light', view: 'line', ref: 'abcdefg2' })
    expect(embedOptions(new URLSearchParams('theme=<x>&view=huge&ref="onload='))).toEqual({ theme: 'dark', view: 'card', ref: null })
  })
  it('the line to paste frames it with no script allowed', () => {
    const s = embedSnippet('5', { theme: 'light', view: 'line', ref: 'abcdefg2' })
    expect(s).toContain('src="https://qwoop.fun/embed/5?view=line&theme=light&ref=abcdefg2"')
    expect(s).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"')
    expect(s).not.toContain('allow-scripts')
  })
})

describe('who controls it, in words', () => {
  it('says only what the chain says', () => {
    expect(controlLine({ manager: true, freeze: true, clawback: true, lastChange: null })).toBe('Its issuer can freeze it and take it back.')
    expect(controlLine({ manager: false, freeze: false, clawback: false, lastChange: '2022-12-02T10:00:00.000Z' })).toBe('No freeze, no clawback, no manager: nobody can change its rules. Control last changed 2 Dec 2022.')
    expect(controlLine(null)).toBe('')
    expect(changeText({ field: 'freeze', from: 'A'.repeat(58), to: null })).toBe('Freeze dropped for good')
    expect(changeText({ field: 'destroyed', from: null, to: null })).toBe('Asset destroyed')
  })
  it('finds the asset id in an id or a link', () => {
    expect([assetIn('31566704'), assetIn(' https://qwoop.fun/m/31566704?x=1 '), assetIn('https://vestige.fi/asset/5'), assetIn('abc'), assetIn('0')]).toEqual(['31566704', '31566704', '5', null, null])
  })
})
