import { explorerTx, fmtBps, shortAddress } from '@/lib/format'
import { Icon } from './Icon'
import { type StatsResponse, accountLink, falconShare, fmtInt, fmtMicro, fmtStamp } from '@/lib/stats'

/**
 * How the actions made through Qwoop in the period were signed: Falcon-1024 (post-quantum) or
 * Ed25519, read from each transaction's signature on chain, and the treasury's own account type.
 */
export function StatsPostQuantum({ data }: { readonly data: StatsResponse }) {
  const pq = data.totals.current.postQuantum
  if (pq === undefined) return null
  const share = falconShare(pq)
  const running = new Date(data.period.until).getTime() < new Date(data.period.to).getTime()
  const none = `No signed actions${running ? ' yet' : ''} in ${data.period.label}`
  const total = pq.falcon.actions + pq.ed25519.actions + pq.other.actions
  const treasury = data.chain?.treasury ?? null
  const signed = treasury?.signed ?? null
  const falconTreasury = signed?.signer === 'pqsig'
  const treasuryHref = treasury ? accountLink(treasury.address) : null

  return (
    <section className="st-pq" aria-labelledby="st-pq-t">
      <div className="st-sec-head">
        <h2 id="st-pq-t">Post-quantum</h2>
        <span className="st-pq-tag">Falcon-1024 signatures</span>
      </div>
      <div className="st-facts">
        <article className="st-w">
          <h3>Signed with Falcon-1024</h3>
          {total > 0 ? <p className="st-w-v tnum">{fmtInt(pq.falcon.actions)}</p> : <p className="st-w-none">{none}</p>}
          {total > 0 && (
            <p className="fine">
              {fmtBps(share.actionsBps ?? 0)} of {fmtInt(total)} actions, {fmtMicro(pq.falcon.volume)} ({fmtBps(share.volumeBps ?? 0)} of the ALGO). Ed25519:{' '}
              {fmtInt(pq.ed25519.actions)}
              {pq.other.actions > 0 ? `; other: ${fmtInt(pq.other.actions)}` : ''}
            </p>
          )}
        </article>
        <article className="st-w">
          <h3>Falcon wallets</h3>
          {pq.falcon.wallets > 0 ? <p className="st-w-v tnum">{fmtInt(pq.falcon.wallets)}</p> : <p className="st-w-none">{total > 0 ? 'No Falcon wallet in this period' : none}</p>}
          {pq.wallets > 0 && (
            <p className="fine">
              {fmtBps(share.walletsBps ?? 0)} of the {fmtInt(pq.wallets)} {pq.wallets === 1 ? 'wallet' : 'wallets'} that signed an action
            </p>
          )}
        </article>
        <article className="st-w">
          <h3 className="h-ico"><Icon name="falcon" size={18} />Terminal swaps with Falcon</h3>
          {pq.falcon.terminalActions > 0 ? <p className="st-w-v tnum">{fmtInt(pq.falcon.terminalActions)}</p> : <p className="st-w-none">No Falcon swaps in the Terminal in this period</p>}
          <p className="fine">
            {pq.falcon.terminalActions > 0 ? `${fmtMicro(pq.falcon.terminalVolume)} swapped. ` : ''}
            {fmtInt(pq.ed25519.terminalActions)} {pq.ed25519.terminalActions === 1 ? 'swap' : 'swaps'} with Ed25519 ({fmtMicro(pq.ed25519.terminalVolume)})
          </p>
        </article>
        <article className="st-w">
          <h3>Treasury account</h3>
          {falconTreasury ? <p className="st-w-v">Falcon-1024</p> : <p className="st-w-none">{treasury ? 'No signed swap indexed yet' : 'Read from the buyback app when the node answers'}</p>}
          {treasury && (
            <p className="fine">
              {treasuryHref ? (
                <a href={treasuryHref} target="_blank" rel="noreferrer" className="tnum" title={treasury.address}>
                  {shortAddress(treasury.address)}
                </a>
              ) : (
                <span className="tnum st-addr">{treasury.address}</span>
              )}
              {signed && (
                <>
                  {' · '}
                  <a href={explorerTx(signed.txid)} target="_blank" rel="noreferrer">
                    latest swap
                  </a>{' '}
                  {fmtStamp(signed.at)}
                </>
              )}
            </p>
          )}
        </article>
      </div>
      <p className="fine">
        Read from the signature of each transaction on chain. Counted: buys and sells on a bonding curve, Window deposits, and swaps built by the Qwoop Terminal. Falcon-1024 is a post-quantum
        signature scheme that Algorand accounts can sign with, such as Pera Quantum Accounts. Swaps in a coin&apos;s pool sent from other apps are not counted here. Other: multisig, logic signature, or a
        signature the indexer did not see.
      </p>
    </section>
  )
}
