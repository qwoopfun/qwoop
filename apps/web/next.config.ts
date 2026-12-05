import type { NextConfig } from 'next'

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
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }]
  },
}

export default config
