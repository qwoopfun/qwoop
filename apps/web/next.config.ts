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
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()' },
]

const config: NextConfig = {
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
      // the wallet pictures never change in place: a new drawing goes in a new folder (/pfp/72 → /pfp/<n>)
      { source: '/pfp/72/:file*', headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }] },
    ]
  },
}

export default config
