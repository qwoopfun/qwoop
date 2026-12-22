import type { NextConfig } from 'next'

// A production build is for mainnet only: without the network set (or with a typo, a space or a
// newline in it), the site would quietly build for testnet. Failing the build keeps the last good
// deployment live.
if (process.env.VERCEL_ENV === 'production' && process.env.NEXT_PUBLIC_QWOOP_NETWORK !== 'mainnet') {
  throw new Error(`NEXT_PUBLIC_QWOOP_NETWORK must be exactly "mainnet" for a production build (it is ${JSON.stringify(process.env.NEXT_PUBLIC_QWOOP_NETWORK ?? null)}).`)
}

// The Content-Security-Policy is built per request with a fresh nonce in proxy.ts (lib/csp.ts),
// so every page renders on request. The headers below are the same on every response.
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()' },
]

// Link previews read the title, description and share card from <head>. Next.js streams a page's
// metadata into <body> for any visitor it does not know as such a bot, so an unknown unfurler (Mastodon,
// Bluesky, iframely, a wallet's in-app preview) found an empty <head> and the page's first words,
// "Loading…". Next's own list (16.5) plus the other unfurlers and anything that calls itself a bot,
// crawler, spider or preview: a person matched by mistake only waits for the metadata, nothing breaks.
const NEXT_DEFAULT_BOTS =
  '[\\w-]-Google|Google-[\\w-]|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight'
const MORE_UNFURLERS =
  'TelegramBot|Mastodon|Pleroma|Akkoma|Misskey|Bluesky|Cardyb|Iframely|Embedly|Pinterest|Viber|Signal|KakaoTalk|Snapchat|MicrosoftPreview|Teams|Zoom|Valve|Steam|Nuzzel|Qwantify|Feedly|bot\\b|bot/|crawler|spider|preview|unfurl|fetcher'
const HTML_LIMITED_BOTS = new RegExp(`${NEXT_DEFAULT_BOTS}|${MORE_UNFURLERS}`, 'i')

const config: NextConfig = {
  htmlLimitedBots: HTML_LIMITED_BOTS,
  // a second build next to the main one (a local preview against other data), never on Vercel
  ...(process.env.QWOOP_DIST_DIR ? { distDir: process.env.QWOOP_DIST_DIR } : {}),
  // the dev badge would sit on the wallet button (bottom left)
  devIndicators: { position: 'bottom-right' },
  poweredByHeader: false,
  reactStrictMode: true,
  // Vestige closes on Dec 31, 2026: its links are vestige.fi/asset/<id> (and /asset-manager/<id>), so the same path on
  // qwoop.fun opens the token on the Market (/m moves a Qwoop launch on to /t by itself)
  async redirects() {
    return [
      { source: '/asset/:id(\\d{1,20})', destination: '/m/:id', permanent: false },
      { source: '/asset-manager/:id(\\d{1,20})', destination: '/m/:id', permanent: false },
    ]
  },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      // no page of the site may be framed, except the card made for it (/embed/<asset id>: no script, no wallet,
      // nothing to sign; its own policy is in app/embed/[asset]/route.ts)
      { source: '/((?!embed/\\d{1,20}$).*)', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] },
      // the wallet pictures never change in place: a new drawing goes in a new folder (/pfp/72 → /pfp/<n>)
      { source: '/pfp/72/:file*', headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }] },
    ]
  },
}

export default config
