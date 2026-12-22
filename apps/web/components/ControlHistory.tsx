'use client'

import { useEffect, useState } from 'react'
import { type AssetControl, type ControlChange, NETWORK, api } from '@/lib/api'
import { shortAddress } from '@/lib/format'
import { explorer } from '@/lib/market'

const ROLE = { manager: 'Manager', reserve: 'Reserve', freeze: 'Freeze', clawback: 'Clawback' } as const
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** What one change did, in words. */
export function changeText(c: Pick<ControlChange, 'field' | 'from' | 'to'>): string {
  if (c.field === 'destroyed') return 'Asset destroyed'
  return c.to === null ? `${ROLE[c.field]} dropped for good` : `${ROLE[c.field]} moved from ${shortAddress(c.from ?? '')} to ${shortAddress(c.to)}`
}

/**
 * Every time an asset's manager, reserve, freeze or clawback address moved or was dropped, each with its
 * transaction (the API's /v1/assets/<id>/control). Nothing is shown when it cannot be read: the facts
 * above it stand on their own.
 */
export function ControlHistory({ asset }: { asset: string }) {
  const [d, setD] = useState<AssetControl | null>(null)
  const [all, setAll] = useState(false)
  useEffect(() => {
    const ac = new AbortController()
    setD(null)
    api.assetControl(asset, ac.signal).then(setD, () => undefined)
    return () => ac.abort()
  }, [asset])
  if (d === null) return null
  const shown = all ? d.changes : d.changes.slice(0, 4)
  return (
    <div className="ctl-h">
      <h3>Control history</h3>
      {d.changes.length === 0 ? (
        <p className="fine">{d.complete ? 'None of its addresses has changed since the asset was made.' : 'Being read from the chain: back in a few minutes.'}</p>
      ) : (
        <ol>
          {shown.map((c) => (
            <li key={`${c.round}${c.txid}${c.field}`}>
              <span className="tnum">{day(c.time)}</span>
              <a className="linkish" href={explorer(NETWORK, 'transaction', c.txid)} target="_blank" rel="noopener noreferrer">
                {changeText(c)}
              </a>
            </li>
          ))}
        </ol>
      )}
      {d.changes.length > 4 && !all && (
        <button type="button" className="linkish" onClick={() => setAll(true)}>
          All {d.changes.length} changes
        </button>
      )}
    </div>
  )
}
