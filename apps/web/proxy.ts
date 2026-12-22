import { NextResponse, type NextRequest } from 'next/server'
import { buildCsp, newNonce } from '@/lib/csp'

// A fresh nonce for every page request. Next.js reads it from the request's CSP header while it
// renders and puts it on every script it writes; the browser gets the same policy in the response.
// The other security headers are static and stay in next.config.ts.
export function proxy(request: NextRequest) {
  const csp = buildCsp({
    nonce: newNonce(),
    api: process.env.NEXT_PUBLIC_QWOOP_API,
    dev: process.env.NODE_ENV === 'development',
  })
  const headers = new Headers(request.headers)
  headers.set('Content-Security-Policy', csp)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set('Content-Security-Policy', csp)
  return response
}

export const config = {
  matcher: [
    {
      // pages only: built files, icons and router prefetches need no policy of their own
      // the embed card sends its own policy (app/embed/[asset]/route.ts); only the card itself, so any other path
      // under /embed keeps the site's, which no page may frame
      // also not the share cards (PNGs) and the public images (avatars, team photos)
      source: '/((?!embed/\\d{1,20}$|_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png|demo/|pfp/|team/|.*opengraph-image|.*\\.(?:webp|png|svg|ico|woff2)$).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
}
