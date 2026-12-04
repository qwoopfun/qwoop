import { notOfficial } from '@/lib/reserved'

/** "Not the official USDC": shown wherever a token whose ticker or name copies a well-known one appears. */
export function NotOfficial({ ticker, name, asset, long = false }: { ticker: string; name: string; asset?: string | null | undefined; long?: boolean }) {
  const of = notOfficial(ticker, name, asset)
  if (!of) return null
  const why = `Anyone can launch any name on Qwoop. This token's name or ticker looks like ${of}, but it is not ${of}: check the asset ID before you buy.`
  return (
    <span className={`badge badge-warn${long ? ' badge-long' : ''}`} title={why}>
      Not the official {of}
      {long && <span className="sr-only">. {why}</span>}
    </span>
  )
}
