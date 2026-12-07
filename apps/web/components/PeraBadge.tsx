'use client'

import { useEffect, useState } from 'react'
import { NETWORK } from '@/lib/api'
import { explorer } from '@/lib/market'

/** Pera's verification tiers for an ASA (its public API: /v1/public/assets/:id/). */
type Tier = 'trusted' | 'verified' | 'unverified' | 'suspicious'

const HOST: Partial<Record<typeof NETWORK, string>> = {
  mainnet: 'https://mainnet.api.perawallet.app',
  testnet: 'https://testnet.api.perawallet.app',
}
// one request per asset per page load; Pera's CDN keeps each answer 4 hours
const tiers = new Map<string, Promise<Tier | null>>()

function peraTier(asset: string): Promise<Tier | null> {
  const host = HOST[NETWORK]
  if (!host || !/^\d{1,20}$/.test(asset)) return Promise.resolve(null)
  let p = tiers.get(asset)
  if (!p) {
    p = fetch(`${host}/v1/public/assets/${asset}/`, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { verification_tier?: string } | null) => {
        const t = j?.verification_tier
        return t === 'trusted' || t === 'verified' || t === 'unverified' || t === 'suspicious' ? t : null
      })
      .catch(() => {
        tiers.delete(asset) // a failed read is tried again on the next page
        return null
      })
    tiers.set(asset, p)
  }
  return p
}

function usePeraTier(asset: string): Tier | null {
  const [tier, setTier] = useState<Tier | null>(null)
  useEffect(() => {
    let alive = true
    setTier(null)
    void peraTier(asset).then((t) => alive && setTier(t))
    return () => {
      alive = false
    }
  }, [asset])
  return tier
}

/** Pera's mark (the official logo, from @perawallet's own assets), drawn in the badge's colour. */
function PeraMark() {
  return (
    <svg viewBox="50 45 100 110" width="12" height="12" aria-hidden="true" fill="currentColor">
      <path d="M106.1,64.3c2.2,9.1,1.5,17-1.7,17.8c-3.1,0.8-7.4-6-9.6-15c-2.2-9.1-1.5-17,1.7-17.8C99.6,48.5,103.9,55.2,106.1,64.3z" />
      <path d="M142.2,72.1c-4.8-5.1-14.5-3.7-21.6,3.1c-7,6.9-8.8,16.6-4,21.7c4.8,5.1,14.5,3.7,21.6-3.1C145.3,86.9,147.1,77.2,142.2,72.1z" />
      <path d="M103.7,150.8c3.1-0.8,3.7-9.2,1.4-18.8c-2.3-9.6-6.7-16.8-9.8-16c-3.1,0.8-3.7,9.2-1.4,18.8C96.2,144.3,100.6,151.5,103.7,150.8z" />
      <path d="M72.1,76.8c9,2.6,15.5,7.3,14.6,10.3c-0.9,3.1-8.9,3.4-17.8,0.8s-15.5-7.3-14.6-10.3C55.1,74.5,63.1,74.1,72.1,76.8z" />
      <path d="M130.2,111.5c9.5,2.8,16.5,7.6,15.6,10.6c-0.9,3.1-9.3,3.3-18.8,0.5c-9.5-2.8-16.5-7.6-15.6-10.6C112.2,108.9,120.7,108.7,130.2,111.5z" />
      <path d="M82.1,105c-2.2-2.3-9.5,1-16.3,7.5c-6.8,6.4-10.4,13.5-8.2,15.8c2.2,2.3,9.5-1,16.3-7.5C80.7,114.4,84.3,107.3,82.1,105z" />
    </svg>
  )
}

/**
 * What Pera Wallet says about this ASA, read in the browser from Pera's public API: "Verified on
 * Pera" for a verified or trusted asset (the blue check holders see in Pera), a warning for one Pera
 * marks suspicious, nothing for an unverified one or when Pera can't be reached.
 */
export function PeraBadge({ asset }: { asset: string }) {
  const tier = usePeraTier(asset)
  if (tier === 'verified' || tier === 'trusted') {
    return (
      <a
        className="mk-flag ok pera-flag"
        href={explorer(NETWORK, 'asset', asset)}
        target="_blank"
        rel="noopener noreferrer"
        title={`Pera Wallet lists asset ${asset} as ${tier}: it carries Pera's check.`}
      >
        <PeraMark /> Verified on Pera
      </a>
    )
  }
  if (tier === 'suspicious') {
    return (
      <span className="mk-flag warn pera-flag" title={`Pera Wallet marks asset ${asset} as suspicious.`}>
        <PeraMark /> Pera: suspicious
      </span>
    )
  }
  return null
}
