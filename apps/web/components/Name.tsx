'use client'

import { walletName } from '@/lib/format'
import { useNfd, useOwnProfile } from '@/lib/names'

/** A wallet's name: the one it set on its profile, else its verified NFD (with a check), else the generated name. */
export function Name({ address }: { address: string }) {
  const nfd = useNfd(address)
  const own = useOwnProfile(address)?.name
  if (own) return <span title={nfd ? `${own} (${nfd}) · ${address}` : `${own} · ${address}`}>{own}</span>
  if (!nfd) return <>{walletName(address)}</>
  return (
    <span className="nfd" title={`${nfd}, a verified NFD for ${address}`}>
      {nfd}
      <svg viewBox="0 0 12 12" width="12" height="12" className="nfd-check" role="img" aria-label="verified NFD">
        <path d="M6 .8l1.4 1 1.7-.1.6 1.6 1.4 1-.5 1.7.5 1.6-1.4 1-.6 1.6-1.7-.1L6 11.2l-1.4-1-1.7.1-.6-1.6-1.4-1L1.4 6 .9 4.3l1.4-1 .6-1.6 1.7.1z" fill="currentColor" />
        <path d="M3.9 6.1l1.4 1.4 2.8-2.9" fill="none" stroke="var(--bg)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}
