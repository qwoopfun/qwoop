// Content-Security-Policy of every page, built per request by proxy.ts with a fresh nonce.
// Scripts run only when they carry that nonce ('strict-dynamic' lets the scripts Next.js loads
// load their own chunks), so an injected <script> or inline handler never runs: no 'unsafe-inline'.
// Styles keep 'unsafe-inline': React writes style attributes, which a nonce cannot cover, and a
// style cannot run code. Connect, image and frame sources are the API (REST + WebSocket) and the
// wallets' own endpoints: Pera Connect (its WalletConnect bridge, assets and Google font), Lute
// (a window on lute.app) and the public algod nodes.

export type CspInput = { nonce: string; api?: string | undefined; dev?: boolean | undefined }

const NONCE = /^[A-Za-z0-9+/=_-]{16,}$/

export function newNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

export function buildCsp({ nonce, api: rawApi = '', dev = false }: CspInput): string {
  if (!NONCE.test(nonce)) throw new Error('invalid CSP nonce')
  const api = rawApi.replace(/\/$/, '')
  const apiWs = api.replace(/^http/, 'ws')
  const list = (name: string, ...sources: (string | false | undefined)[]) => [name, ...sources.filter(Boolean)].join(' ')
  return [
    "default-src 'self'",
    // 'unsafe-eval' only under `next dev`, where React rebuilds call stacks with eval; never in a build
    list('script-src', "'self'", `'nonce-${nonce}'`, "'strict-dynamic'", dev && "'unsafe-eval'"),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    // the API serves the token images (its own thumbnail cache of the IPFS files)
    list('img-src', "'self'", 'data:', 'blob:', api, 'https://*.perawallet.app', 'https://perawallet.s3-eu-west-3.amazonaws.com', 'https://s3.amazonaws.com'),
    "font-src 'self' https://fonts.gstatic.com",
    // data: because the wallet library reads its own inline SVG icons with fetch (it cannot send anything)
    list('connect-src', "'self'", 'data:', api, apiWs, 'https://*.perawallet.app', 'wss://*.perawallet.app', 'wss://*.walletconnect.org', 'https://*.algonode.cloud', 'https://*.nodely.dev', 'https://*.nodely.io'),
    // 'self': the embed builder shows the site's own card (/embed/<asset id>)
    "frame-src 'self' https://lute.app",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}
