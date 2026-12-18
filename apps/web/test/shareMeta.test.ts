import { describe, expect, it } from 'vitest'
import config from '../next.config'
import { launchShareText, marketShareText, shareMetadata, withTimeout } from '../lib/shareMeta'

const launch = { name: 'Moon Frog', ticker: 'FROG', assetId: '1000001', progressBps: 4_275, holders: 37 }

describe('the share text of a Qwoop launch', () => {
  it('says how far the curve has filled, never a price', () => {
    const s = launchShareText({ ...launch, status: 'curve' })
    expect(s.title).toBe('Moon Frog ($FROG) on Qwoop')
    expect(s.description).toBe('On the bonding curve · 42% to graduation · 37 holders · Terminal on qwoop.fun')
    expect(s.description).not.toMatch(/ALGO|\$\d|price/i)
  })

  it('never shows 100% on an open curve', () => {
    expect(launchShareText({ ...launch, status: 'curve', progressBps: 9_999 }).description).toContain('99% to graduation')
  })

  it('names the pool once it graduated, and the Window while it is open', () => {
    expect(launchShareText({ ...launch, status: 'graduated', holders: 1 }).description).toBe('Trading on Tinyman · 1 holder · Terminal on qwoop.fun')
    expect(launchShareText({ ...launch, status: 'completed' }).description).toBe('Curve full · 37 holders · Terminal on qwoop.fun')
    expect(launchShareText({ ...launch, status: 'window', holders: 0 }).description).toBe('Launch Window open: every deposit pays the same price · Terminal on qwoop.fun')
  })

  it('strips bidi overrides and zero-width characters from the chain', () => {
    expect(launchShareText({ ...launch, name: 'Moon‮ Frog​', status: 'curve' }).title).toBe('Moon Frog ($FROG) on Qwoop')
  })

  it('warns first when the token copies a reserved ticker', () => {
    const s = launchShareText({ ...launch, ticker: 'USDC', name: 'USDC', status: 'curve' })
    expect(s.description.startsWith('Not the official $USDC')).toBe(true)
  })
})

describe('the share text of a Terminal token', () => {
  const t = { assetId: '2000002', name: 'Some Token', unitName: 'SOME', traders24h: 12 }

  it('names the pool and the day of trading', () => {
    expect(marketShareText(t)).toEqual({ title: 'Some Token ($SOME) on Qwoop', description: 'Trading on Tinyman · 12 traders in 24h · Terminal on qwoop.fun' })
    expect(marketShareText({ ...t, amm: 'pact', traders24h: 0, verified: true }).description).toBe('Verified by Tinyman · Trading on Pact · Terminal on qwoop.fun')
  })

  it('does not say the name twice', () => {
    expect(marketShareText({ assetId: '31566704', name: 'USDC', unitName: 'USDC', traders24h: 3 }).title).toBe('USDC on Qwoop')
  })

  it('falls back to the asset id without a unit name', () => {
    expect(marketShareText({ assetId: '3', name: null, unitName: null, traders24h: 0 }).title).toBe('#3 on Qwoop')
  })
})

describe('the metadata of a shared token page', () => {
  it('carries the canonical URL, the Open Graph and the X fields', () => {
    const m = shareMetadata('/t/1000001', 'Moon Frog ($FROG)', { title: 'Moon Frog ($FROG) on Qwoop', description: 'd' })
    expect(m.title).toBe('Moon Frog ($FROG)')
    expect(m.alternates?.canonical).toBe('/t/1000001')
    expect(m.openGraph).toMatchObject({ siteName: 'Qwoop', url: 'https://qwoop.fun/t/1000001', title: 'Moon Frog ($FROG) on Qwoop', description: 'd' })
    expect(m.twitter).toMatchObject({ card: 'summary_large_image', title: 'Moon Frog ($FROG) on Qwoop' })
  })

  it('never waits on a slow API', async () => {
    await expect(withTimeout(new Promise(() => {}), 10)).rejects.toThrow('metadata_timeout')
    await expect(withTimeout(Promise.resolve(7), 1_000)).resolves.toBe(7)
  })
})

describe('the link previews that get the metadata in <head>', () => {
  const bots = config.htmlLimitedBots as RegExp
  it('covers X, Telegram, Discord, WhatsApp and the unfurlers Next.js does not list', () => {
    for (const ua of [
      'Twitterbot/1.0',
      'TelegramBot (like TwitterBot)',
      'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
      'WhatsApp/2.23.20.0',
      'facebookexternalhit/1.1',
      'Mastodon/4.3.0 (http.rb/5.2.0; +https://mastodon.social/)',
      'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
      'Iframely/1.3.1 (+https://iframely.com/docs/about)',
      'Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)',
      'Mozilla/5.0 (compatible; SomeNewBot/1.0)',
    ]) expect(bots.test(ua), ua).toBe(true)
  })

  it('leaves people in browsers on the streamed page', () => {
    for (const ua of [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:132.0) Gecko/20100101 Firefox/132.0',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    ]) expect(bots.test(ua), ua).toBe(false)
  })
})
