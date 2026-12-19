'use client'

import { useCallback, useState } from 'react'
import { imageSrc, sized } from '@/lib/image'
import type { TokenView } from '@/lib/view'
import { SEAL_BG, type Seal, sealOf } from '@/lib/seal'

/**
 * The token's image from its IPFS link, through the API's cache. Until it loads, and whenever there
 * is none or it fails, the token's seal: a figure drawn from the token itself, with its initial.
 */
export function TokenImage({ t, size = 40, className = '' }: { t: Pick<TokenView, 'hue' | 'ticker' | 'name' | 'imageCid' | 'image'>; size?: number | '100%'; className?: string }) {
  const seal = sealOf(t.hue, t.ticker)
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
    <span className={`timg ${show && loaded === src ? 'timg-on' : ''} ${className}`} style={{ width: size, height: size, background: SEAL_BG, color: 'var(--tx)' }} aria-hidden>
      <svg viewBox="0 0 100 100">
        <SealFigure s={seal} />
        <text className="seal-t" x="50" y="65" textAnchor="middle">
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

const HEX = (r: number) =>
  Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i - Math.PI / 2
    return `${(50 + r * Math.cos(a)).toFixed(1)},${(50 + r * Math.sin(a)).toFixed(1)}`
  }).join(' ')

/** The seal's figure, kept to the edge so the initial stays clear in the middle. */
function SealFigure({ s }: { s: Seal }) {
  return (
    <g transform={`rotate(${s.turn} 50 50)`} fill="none" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
      {s.kind === 'rings' && (
        <>
          <circle cx="50" cy="50" r="41" stroke={s.a} />
          <circle cx="50" cy="50" r="31" stroke={s.b} strokeDasharray="58 137" opacity=".8" />
        </>
      )}
      {s.kind === 'quarters' && (
        <>
          <circle cx="50" cy="50" r="41" stroke={s.a} strokeDasharray="52.4 12" />
          <circle cx="50" cy="50" r="31" stroke={s.b} strokeDasharray="3 9.2" opacity=".8" />
        </>
      )}
      {s.kind === 'bands' && (
        <>
          <path d="M9 37 37 9M9 52 52 9" stroke={s.a} />
          <path d="M91 63 63 91M91 48 48 91" stroke={s.b} opacity=".8" />
        </>
      )}
      {s.kind === 'hex' && (
        <>
          <polygon points={HEX(42)} stroke={s.a} />
          <polygon points={HEX(32)} stroke={s.b} opacity=".55" strokeDasharray="8 8" />
        </>
      )}
    </g>
  )
}
