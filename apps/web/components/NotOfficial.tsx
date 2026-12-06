import { cleanLabel } from '@qwoop/market'
import { isOfficialQwoop, notOfficial } from '@/lib/reserved'

interface Props {
  ticker: string
  name: string
  asset?: string | null | undefined
  /** The launch's creator and factory, where the data has them: $QWOOP's own launch is known by them before its ASA id is set. */
  creator?: string | null | undefined
  factoryAppId?: string | null | undefined
  long?: boolean
}

/** "Not the official USDC": shown wherever a token whose ticker or name copies a well-known one appears. */
export function NotOfficial({ ticker, name, asset, creator, factoryAppId, long = false }: Props) {
  const of = notOfficial(ticker, name, asset, undefined, { creator, factoryAppId })
  if (!of) return null
  const why = `Anyone can launch any name on Qwoop. This token's name or ticker looks like ${of}, but it is not ${of}: check the asset ID before you buy.`
  return (
    <span className={`badge badge-warn${long ? ' badge-long' : ''}`} title={why}>
      Not the official {of}
      {long && <span className="sr-only">. {why}</span>}
    </span>
  )
}

/** "Official $QWOOP": the real one says so, so the missing warning is not the only sign. */
export function OfficialQwoop({ ticker, name, asset, creator, factoryAppId }: Omit<Props, 'long'>) {
  if (!isOfficialQwoop(ticker, name, asset, undefined, { creator, factoryAppId })) return null
  return (
    <span className="badge badge-official" title="The official $QWOOP, launched by the Qwoop team.">
      Official $QWOOP
    </span>
  )
}

/**
 * A name or ticker from the chain: invisible bidi controls and zero-width characters out, and
 * isolated so a right-to-left run cannot reorder the text around it.
 */
export function Label({ s }: { s: string | null | undefined }) {
  return <bdi>{cleanLabel(s ?? '')}</bdi>
}
