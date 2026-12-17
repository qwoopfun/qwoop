import algosdk from 'algosdk'
import type { Metadata } from 'next'
import Link from 'next/link'
import { DemoProfileView, LiveProfile } from '@/components/Profile'
import { LIVE } from '@/lib/api'
import { DEMO_NOW } from '@/lib/demo'
import { demoProfile } from '@/lib/demoProfile'
import { walletName } from '@/lib/format'
import './profile.css'

type Params = { params: Promise<{ address: string }> }

/** A real Algorand address: 58 base32 characters with a valid checksum. */
// the canonical spelling only: the 3 other spellings of the same account (GHSA-fqqf) are not profiles
const valid = (a: string) => /^[A-Z2-7]{58}$/.test(a) && algosdk.isValidAddress(a) && algosdk.encodeAddress(algosdk.decodeAddress(a).publicKey) === a

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const address = (await params).address
  if (!valid(address)) return { title: 'Not an Algorand address', robots: { index: false } }
  // the generated name (an NFD is read in the browser); any wallet has a page, so none is indexed
  const name = walletName(address)
  return {
    title: { absolute: `${name} on Qwoop` },
    description: `${name}'s positions, calls and coins launched on Qwoop.`,
    robots: { index: false },
    openGraph: { title: `${name} on Qwoop` },
  }
}

/** A wallet's public profile: /u/<address>, for any address. */
export default async function ProfilePage({ params }: Params) {
  const address = (await params).address
  if (!valid(address)) {
    return (
      <main className="wrap narrow pf">
        <header className="page-head">
          <h1>Not an Algorand address</h1>
        </header>
        <p className="empty">
          Profiles live at /u/ followed by a wallet address: 58 capital letters and digits. Check the link, or <Link href="/">go to the terminal</Link>.
        </p>
      </main>
    )
  }
  if (LIVE) return <LiveProfile address={address} />
  return <DemoProfileView address={address} data={demoProfile(address)} now={DEMO_NOW} />
}
