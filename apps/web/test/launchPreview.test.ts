import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { type LaunchDraft, LaunchPreview } from '../components/LaunchPreview'

const draft: LaunchDraft = { name: '', ticker: '', about: '', localImage: null, image: '', links: [], clash: null, firstBuyBps: null, when: null }
const html = (d: Partial<LaunchDraft>) => renderToStaticMarkup(createElement(LaunchPreview, { d: { ...draft, ...d } }))

describe('LaunchPreview', () => {
  it('starts with placeholders and the numbers every launch has on the curve', () => {
    const h = html({})
    expect(h).toContain('Your token')
    expect(h).toContain('16K ALGO') // the fresh curve's market cap
    expect(h).toContain('40,000 ALGO') // what fills it
    expect(h).toContain('0%')
  })

  it('shows what was typed, as text, with nothing to click', () => {
    const h = html({ name: '<b>Otter</b>', ticker: 'OTTER', about: 'https://otter.fun', firstBuyBps: 60, clash: 'USDC' })
    expect(h).toContain('&lt;b&gt;Otter')
    expect(h).toContain('0.6% locked')
    expect(h).toContain('Not the official USDC')
    expect(h).not.toContain('<a ')
  })

  it('draws a local picture only from a blob: URL', () => {
    expect(html({ localImage: 'blob:https://qwoop.fun/1' })).toContain('src="blob:https://qwoop.fun/1"')
    expect(html({ localImage: 'https://evil.example/x.png' })).not.toContain('evil.example')
  })
})
