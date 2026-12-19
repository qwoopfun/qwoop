'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { type Positions, api, micro } from '@/lib/api'
import { fmtAlgo, fmtTokens } from '@/lib/format'
import { useAlgoBalance } from '@/lib/useAlgoBalance'
import { Label } from './NotOfficial'

type Held = Positions['positions'][number]

const held = (p: Held) => micro(p.inApp) + micro(p.wallet) + micro(p.locked)

/**
 * The top of the open wallet menu (D2): the ALGO it can spend, what its Qwoop tokens are worth at the
 * last indexed price, the network fee line, and its three biggest positions. Read when the menu opens.
 */
export function WalletSummary({ address, onGo }: { address: string; onGo: () => void }) {
  const { spendable } = useAlgoBalance()
  const [pos, setPos] = useState<Positions | null | 'failed'>(null)
  useEffect(() => {
    let live = true
    api
      .positions(address)
      .then((p) => live && setPos(p))
      .catch(() => live && setPos('failed'))
    return () => {
      live = false
    }
  }, [address])

  const list = pos && pos !== 'failed' ? pos.positions.filter((p) => held(p) > 0).map((p) => ({ p, worth: held(p) * Number(p.price) })) : []
  list.sort((a, b) => b.worth - a.worth)
  const total = list.reduce((n, x) => n + x.worth, 0)

  return (
    <div className="wsum">
      <dl className="wsum-grid">
        <div>
          <dt>ALGO</dt>
          <dd className="tnum">{spendable === null ? '…' : fmtAlgo(Number(spendable) / 1e6)}</dd>
        </div>
        <div>
          <dt>Positions</dt>
          <dd className="tnum">{pos === null ? '…' : pos === 'failed' ? '–' : `${fmtAlgo(total)} ALGO`}</dd>
        </div>
      </dl>
      <p className="wsum-gas">0 ALGO network fee on most trades</p>
      {list.length > 0 && (
        <ul className="wsum-pos" aria-label="Your biggest positions">
          {list.slice(0, 3).map(({ p, worth }) => (
            <li key={`${p.factoryAppId}:${p.launchId}`}>
              <Link prefetch={false} href={`/t/${p.assetId}`} onClick={onGo}>
                <span className="wsum-tk">
                  <Label s={p.ticker} />
                </span>
                <span className="tnum wsum-n">{fmtTokens(held(p))}</span>
                <span className="tnum">{fmtAlgo(worth)} ALGO</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
