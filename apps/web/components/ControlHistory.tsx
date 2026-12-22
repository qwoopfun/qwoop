'use client'

import { useEffect, useRef, useState } from 'react'
import { type AssetControl, NETWORK, api } from '@/lib/api'
import { changeText, day, useLines } from '@/lib/controlUse'
import { explorer } from '@/lib/market'

/**
 * Every time an asset's manager, reserve, freeze or clawback address moved or was dropped, each with its
 * transaction (the API's /v1/assets/<id>/control). Nothing is shown when it cannot be read: the facts
 * above it stand on their own.
 */
export function ControlHistory({ asset, decimals, unit }: { asset: string; decimals: number | null; unit: string }) {
  const [d, setD] = useState<AssetControl | null>(null)
  const [all, setAll] = useState(false)
  useEffect(() => {
    const ac = new AbortController()
    setD(null)
    api.assetControl(asset, ac.signal).then(setD, () => undefined)
    return () => ac.abort()
  }, [asset])
  // a link to #control (the wallet's note, "Your tokens") lands here once the history is read, its panel open
  const box = useRef<HTMLDivElement>(null)
  const ready = d !== null
  useEffect(() => {
    if (!ready || window.location.hash !== '#control') return
    const panel = box.current?.closest('details')
    if (panel) panel.open = true
    box.current?.scrollIntoView({ block: 'center' })
  }, [ready])
  if (d === null) return null
  const uses = useLines(d.used, { decimals, unit, defaultFrozen: d.now.defaultFrozen })
  const last = d.used?.latest?.[0]
  const shown = all ? d.changes : d.changes.slice(0, 4)
  return (
    <div className="ctl-h" id="control" ref={box}>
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
      {uses.length > 0 && (
        <>
          <h3>Freeze and clawback, used</h3>
          {uses.map((t) => (
            <p key={t} className="ctl-u">
              {t}
            </p>
          ))}
          {last && (
            <a className="linkish" href={explorer(NETWORK, 'transaction', last.txid)} target="_blank" rel="noopener noreferrer">
              The last one on chain ↗
            </a>
          )}
        </>
      )}
    </div>
  )
}
