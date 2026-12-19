'use client'

import { useEffect, useState } from 'react'
import { CopyIcon } from './CoinsView'

/**
 * A token's asset ID with a copy button: the ID is what holders paste into a wallet or a DEX
 * (on Algorand the "contract address" of a token is its ASA id). Click copies; "Copied" for 1.5 s.
 */
export function CopyAsa({ asset, prefix = 'ASA' }: { asset: string; prefix?: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1500)
    return () => clearTimeout(t)
  }, [done])
  const copy = () => {
    void navigator.clipboard?.writeText(asset).then(
      () => setDone(true),
      () => {},
    )
  }
  return (
    <button type="button" className={`asa-copy tnum ${done ? 'on' : ''}`} onClick={copy} title={`Copy the asset ID ${asset}`} aria-label={`${prefix} ${asset}: copy the asset ID`}>
      {prefix} {asset}
      <CopyIcon done={done} />
      <span className="asa-copy-tip" aria-live="polite">
        {done ? 'Copied' : ''}
      </span>
    </button>
  )
}
