'use client'

import { useState } from 'react'
import { sized } from '@/lib/image'

const API = (process.env.NEXT_PUBLIC_QWOOP_API ?? '').replace(/\/$/, '')

/** An asset's logo as the API keeps it, or `mark` when there is none (`assetId` null) or it does not load. */
export function AssetLogo({ assetId, mark, size = 40 }: { readonly assetId: string | null; readonly mark: string; readonly size?: number }) {
  const [broken, setBroken] = useState(false)
  if (assetId === null || broken || API === '')
    return (
      <span className="a-mark" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }} aria-hidden>
        {mark}
      </span>
    )
  return (
    // an image that failed before React took over never fires onError again: the ref looks once
    // eslint-disable-next-line @next/next/no-img-element
    <img ref={(el) => { if (el?.complete && el.naturalWidth === 0) setBroken(true) }} className="a-logo" src={sized(`${API}/v1/market/logo/${assetId}`, size)} alt="" width={size} height={size} decoding="async" onError={() => setBroken(true)} style={{ width: size, height: size }} />
  )
}
