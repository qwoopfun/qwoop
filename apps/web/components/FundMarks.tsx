/**
 * The real marks of the coins and networks /fund accepts, served from our own origin (public/marks, no third-party
 * requests). Coin and chain icons come from SideShift's coin icon set (sideshift.ai/api/v2/coins/icon), ALGO from
 * the Algorand Foundation's mark, Base is its official blue square (base.org brand). Copied 19 Dec 2026.
 */

const COIN: Record<string, string> = { USDC: 'usdc', USDT: 'usdt', ETH: 'eth', SOL: 'sol', ALGO: 'algo' }

const NET: Record<string, { mark: string; name: string }> = {
  base: { name: 'Base', mark: 'base' },
  arbitrum: { name: 'Arbitrum', mark: 'arbitrum' },
  ethereum: { name: 'Ethereum', mark: 'eth' },
  polygon: { name: 'Polygon', mark: 'polygon' },
  solana: { name: 'Solana', mark: 'sol' },
  tron: { name: 'Tron', mark: 'tron' },
}

export const networkName = (n: string) => NET[n]?.name ?? n

function Mark({ mark, label, size }: { mark: string | undefined; label: string; size: number }) {
  if (!mark) {
    return (
      <svg className="fund-mark" viewBox="0 0 24 24" width={size} height={size} aria-hidden style={{ color: '#fff' }}>
        <circle cx="12" cy="12" r="12" fill="#163149" />
        <text x="12" y="15.5" textAnchor="middle" fontSize="8" fontWeight="900" fill="currentColor">{label.slice(0, 3)}</text>
      </svg>
    )
  }
  // eslint-disable-next-line @next/next/no-img-element -- tiny local SVGs, no optimisation needed
  return <img className="fund-mark" src={`/marks/${mark}.svg`} width={size} height={size} alt="" aria-hidden />
}

export function CoinMark({ coin, size = 26 }: { coin: string; size?: number }) {
  return <Mark mark={COIN[coin]} label={coin} size={size} />
}

export function NetMark({ network, size = 22 }: { network: string; size?: number }) {
  return <Mark mark={NET[network]?.mark} label={network} size={size} />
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
