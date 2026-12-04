import type { Thesis } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtTokens } from '@/lib/format'
import { micro } from '@/lib/api'
import { WalletDot } from './bits'
import { Name } from './Name'

const KIND = { launch: 'launched', window: 'in the Window', buy: 'bought', exit: 'sold' } as const

/**
 * Why people bought, in their own words: notes written in the transaction itself, so each one
 * shows the position behind it, proven on chain. Only positions from 10 ALGO are listed.
 */
export function ThesisFeed({ theses, now, ticker }: { theses: readonly Thesis[]; now: number; ticker: string }) {
  return (
    <section className="theses">
      <div className="panel-head">
        <h2>Why they bought</h2>
        <span className="fine">written on chain, with the trade</span>
      </div>
      <ul>
        {theses.map((t) => (
          <li key={t.txid}>
            <p className="thesis-body">{t.body}</p>
            <p className="lmeta">
              <span className="creator" title={t.author}>
                <WalletDot address={t.author} />
                <Name address={t.author} />
              </span>
              <span>
                {KIND[t.kind]} {t.kind === 'exit' ? `${fmtTokens(micro(t.tokens))} ${ticker}` : `${fmtAlgo(micro(t.algo))} ALGO`}
              </span>
              <span>{fmtAge(now - t.time)} ago</span>
            </p>
          </li>
        ))}
      </ul>
      <p className="fine">Notes are the writers&apos; own words, not advice. Anyone can report one.</p>
    </section>
  )
}
