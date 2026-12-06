'use client'

import { useCallback, useState } from 'react'
import { imageSrc, sized } from '@/lib/image'
import type { TokenView } from '@/lib/view'

/**
 * The token's image from its IPFS link, through the API's cache. Until it loads, and whenever there
 * is none or it fails, a flat tile in the token's colour with its initial.
 */
export function TokenImage({ t, size = 40, className = '' }: { t: Pick<TokenView, 'hue' | 'ticker' | 'name' | 'imageCid' | 'image'>; size?: number | '100%'; className?: string }) {
  const [a] = t.hue
  const src = t.image ? sized(t.image, size) : imageSrc(t.imageCid, size)
  const [failed, setFailed] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<string | null>(null)
  const show = src !== null && failed !== src
  // an image that loaded or failed before hydration fires no event: read what the browser already knows
  const seen = useCallback(
    (el: HTMLImageElement | null) => {
      if (el?.complete && src) (el.naturalWidth === 0 ? setFailed : setLoaded)(src)
    },
    [src],
  )
  // the initial goes once the image is in, so a transparent image does not show it through
  return (
    <span className={`timg ${show && loaded === src ? 'timg-on' : ''} ${className}`} style={{ width: size, height: size, background: `hsl(${a} 72% 64%)`, color: `hsl(${a} 70% 20%)` }} aria-hidden>
      <svg viewBox="0 0 100 100">
        <text x="50" y="74" textAnchor="middle">
          {t.name.slice(0, 1)}
        </text>
      </svg>
      {show && (
        // eslint-disable-next-line @next/next/no-img-element -- already a WebP sized by the API; next/image would resize it again
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          ref={seen}
          onLoad={() => setLoaded(src)}
          onError={() => setFailed(src)}
        />
      )}
    </span>
  )
}
