import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import { connection } from 'next/server'
import { Wallets, WalletButton } from '@/components/Wallet'
import { Shell } from '@/components/bits'
import { LIVE } from '@/lib/api'
import './globals.css'
import './pages-v2.css'
import './more-v3.css'
import './pages-v4.css'

// Geist for the UI and the numbers (tabular figures, ₀–₉ for the small-price zeros, arrows), Geist Mono for
// addresses, asset ids and transaction ids. Self-hosted variable files, SIL OFL 1.1 (app/fonts/LICENSE.txt).
const geist = localFont({ src: './fonts/Geist-Variable.woff2', variable: '--font-geist', weight: '100 900', display: 'swap' })
const geistMono = localFont({ src: './fonts/GeistMono-Variable.woff2', variable: '--font-geist-mono', weight: '100 900', display: 'swap' })

export const metadata: Metadata = {
  // the share cards' URLs are absolute: X and Telegram fetch them from the real domain
  metadataBase: new URL('https://qwoop.fun'),
  twitter: { card: 'summary_large_image', site: '@qwoopfun' },
  openGraph: { siteName: 'Qwoop', type: 'website' },
  // opened from the Home Screen: full screen, the status bar in black over the page's own colour
  appleWebApp: { capable: true, title: 'Qwoop', statusBarStyle: 'black-translucent' },
  title: { default: 'Qwoop: trade any Algorand token, launch your own', template: '%s · Qwoop' },
  description:
    'Trade any Algorand token with a Tinyman v2 or Pact pool from one Terminal: real logos, what each token’s settings allow, and its top holders. Or launch your own in one transaction: everyone who deposits in its ~28-second Window pays the same price, and liquidity is locked forever.',
}

export const viewport: Viewport = { themeColor: '#000d1a', colorScheme: 'dark', viewportFit: 'cover' }

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // every page renders on request, so Next.js can put the CSP nonce from proxy.ts on its scripts
  await connection()
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable}`}>
      <body>
        <Wallets>
          <Shell wallet={<WalletButton />} canLaunch={LIVE}>
            {children}
          </Shell>
        </Wallets>
      </body>
    </html>
  )
}
