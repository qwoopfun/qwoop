import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import { connection } from 'next/server'
import { Wallets, WalletButton } from '@/components/Wallet'
import { Shell } from '@/components/bits'
import { LIVE } from '@/lib/api'
import './globals.css'

const nunito = localFont({ src: './fonts/nunito-latin-wght.woff2', variable: '--font-nunito', weight: '200 1000', display: 'swap' })

export const metadata: Metadata = {
  title: { default: 'Qwoop: fair launches on Algorand', template: '%s · Qwoop' },
  description: 'Launch a token in one transaction. For the first ~30 seconds everyone pays the same price, liquidity is locked forever, and every token shows a safety score.',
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
