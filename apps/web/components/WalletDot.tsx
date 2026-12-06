'use client'

import { walletPicture } from '@/lib/format'
import { imageSrc } from '@/lib/image'
import { useOwnProfile } from '@/lib/names'

/** A wallet's picture: the one it set on its profile, else the animal and colour of its generated name. */
export function WalletDot({ address }: { address: string }) {
  const p = walletPicture(address)
  const own = imageSrc(useOwnProfile(address)?.avatarCid, 36)
  if (own) return <span className="wdot" style={{ backgroundColor: p.color, backgroundImage: `url(${own})`, backgroundSize: 'cover' }} aria-hidden />
  return <span className="wdot" style={{ backgroundColor: p.color, backgroundImage: `url(${p.src})` }} aria-hidden />
}
