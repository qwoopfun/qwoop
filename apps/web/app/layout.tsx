import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import { connection } from 'next/server'
import { Wallets, WalletButton } from '@/components/Wallet'
import { Shell } from '@/components/bits'
import { LIVE } from '@/lib/api'
import './globals.css'

const nunito = localFont({ src: './fonts/nunito-latin-wght.woff2', variable: '--font-nunito', weight: '200 1000', display: 'swap' })

export const metadata: Metadata = {
  // the share cards' URLs are absolute: X and Telegram fetch them from the real domain
  metadataBase: new URL('https://qwoop.fun'),
  twitter: { card: 'summary_large_image', site: '@qwoopfun' },
  openGraph: { siteName: 'Qwoop', type: 'website' },
  title: { default: 'Qwoop: trade any Algorand token, launch your own', template: '%s · Qwoop' },
  description:
    'Trade any Algorand token with a Tinyman v2 pool from one Terminal: real logos, what each token’s settings allow, and its top holders. Or launch your own in one transaction: everyone who deposits in its ~28-second Window pays the same price, and liquidity is locked forever.',
}

export const viewport: Viewport = { themeColor: '#000d1a', colorScheme: 'dark' }

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // every page renders on request, so Next.js can put the CSP nonce from proxy.ts on its scripts
  await connection()
  return (
    <html lang="en" className={nunito.variable}>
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
