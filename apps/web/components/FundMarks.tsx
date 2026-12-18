/**
 * Small, simplified marks for the coins and networks /fund accepts, drawn here (no images, no third-party requests).
 * They are recognition aids in the brand colours of each coin or chain, not the official logo files.
 */

const COIN: Record<string, { bg: string; fg: string; glyph: React.ReactNode }> = {
  USDC: { bg: '#2775ca', fg: '#fff', glyph: <text x="12" y="16.4" textAnchor="middle" fontSize="12" fontWeight="900">$</text> },
  USDT: { bg: '#26a17b', fg: '#fff', glyph: <path d="M7 7.5h10M12 7.5v10M8.5 11c2.3.9 4.7.9 7 0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /> },
  ETH: { bg: '#627eea', fg: '#fff', glyph: <path d="M12 4.5 7.5 12 12 14.6 16.5 12ZM7.5 13.1 12 19.5l4.5-6.4L12 15.7Z" fill="currentColor" /> },
  SOL: { bg: '#14151a', fg: '#14f195', glyph: <path d="M8 8h9l-1.6 1.8H6.4ZM6.4 11.1H15.4L17 12.9H8ZM8 14.2h9l-1.6 1.8H6.4Z" fill="currentColor" /> },
  ALGO: { bg: '#fff', fg: '#000d1a', glyph: <path d="M6.5 18 11.3 6h1.6l4.6 12h-1.9l-3.5-9.3L8.4 18Z" fill="currentColor" /> },
}

const NET: Record<string, { bg: string; fg: string; glyph: React.ReactNode; name: string }> = {
  base: { name: 'Base', bg: '#0052ff', fg: '#fff', glyph: <circle cx="12" cy="12" r="5.5" fill="currentColor" /> },
  arbitrum: { name: 'Arbitrum', bg: '#213147', fg: '#28a0f0', glyph: <path d="M12 4.8 18.2 8.4v7.2L12 19.2l-6.2-3.6V8.4Z" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" /> },
  ethereum: { name: 'Ethereum', bg: '#627eea', fg: '#fff', glyph: <path d="M12 4.5 7.5 12 12 14.6 16.5 12ZM7.5 13.1 12 19.5l4.5-6.4L12 15.7Z" fill="currentColor" /> },
  polygon: { name: 'Polygon', bg: '#8247e5', fg: '#fff', glyph: <path d="M9 8.5 6 10.2v3.6L9 15.5l3-1.7v-3.6ZM15 8.5l-3 1.7v3.6l3 1.7 3-1.7v-3.6Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /> },
  solana: { name: 'Solana', bg: '#14151a', fg: '#14f195', glyph: <path d="M8 8h9l-1.6 1.8H6.4ZM6.4 11.1H15.4L17 12.9H8ZM8 14.2h9l-1.6 1.8H6.4Z" fill="currentColor" /> },
  tron: { name: 'Tron', bg: '#ff060a', fg: '#fff', glyph: <path d="M6 7l12 2.6L12.4 18ZM6 7l6.4 11M18 9.6 9.3 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /> },
}

export const networkName = (n: string) => NET[n]?.name ?? n

function Mark({ bg, fg, glyph, size }: { bg: string; fg: string; glyph: React.ReactNode; size: number }) {
  return (
    <svg className="fund-mark" viewBox="0 0 24 24" width={size} height={size} aria-hidden style={{ color: fg }}>
      <circle cx="12" cy="12" r="12" fill={bg} />
      {glyph}
    </svg>
  )
}

export function CoinMark({ coin, size = 26 }: { coin: string; size?: number }) {
  const c = COIN[coin] ?? { bg: '#163149', fg: '#fff', glyph: <text x="12" y="16" textAnchor="middle" fontSize="9" fontWeight="900">{coin.slice(0, 3)}</text> }
  return <Mark {...c} size={size} />
}

export function NetMark({ network, size = 22 }: { network: string; size?: number }) {
  const n = NET[network] ?? { bg: '#163149', fg: '#fff', glyph: null, name: network }
  return <Mark bg={n.bg} fg={n.fg} glyph={n.glyph} size={size} />
}

/** SideShift's mark (docs/design/social/logos/sideshift.svg) with its name, in one colour, never tinted to our brand. */
export function SideShiftMark() {
  return (
    <span className="fund-ss">
      <svg viewBox="0 0 192 192" width="16" height="16" aria-hidden>
        <path fill="currentColor" d="M163.34 19.43A81.2 81.2 0 0 0 110.68 0C65.77 0 29.46 36.36 29.46 81.33a81 81 0 0 0 19.4 52.74Z" />
        <path fill="currentColor" d="M28 172.15A81 81 0 0 0 81.22 192c44.9 0 81.21-36.36 81.21-81.33a81 81 0 0 0-19.82-53.3Z" />
      </svg>
      SideShift
    </span>
  )
}
