import { NETWORK } from '@/lib/api'
import { shortAddress } from '@/lib/format'
import { INDEXER_SOURCE, type StatsResponse, accountLink, appLink, fmtMicro, fmtStamp } from '@/lib/stats'

export function AppId({ id }: { readonly id: string }) {
  const href = appLink(id)
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="tnum">
      {id}
    </a>
  ) : (
    <span className="tnum">{id}</span>
  )
}

export function Address({ address }: { readonly address: string }) {
  const href = accountLink(address)
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="tnum" title={address}>
      {shortAddress(address)}
    </a>
  ) : (
    <span className="tnum st-addr">{address}</span>
  )
}

/**
 * Balances and consensus status read from the chain (live, whatever the filters say), and the ids
 * anyone can check them against.
 */
export function StatsChain({ data }: { readonly data: StatsResponse }) {
  const { chain, apps } = data
  const current = apps.factories.at(-1)
  return (
    <section className="st-chain" id="verify" aria-labelledby="st-chain-t">
      <div className="st-sec-head">
        <h2 id="st-chain-t">On chain right now</h2>
        <span className="st-live">Live, not affected by filters</span>
      </div>
      {chain === null ? (
        <p className="empty">{data.chainUnavailable ?? 'The balances could not be read from the node.'}</p>
      ) : (
        <>
          <div className="st-facts">
            <article className="st-w">
              <h3>Held by the factories</h3>
              <p className="st-w-v tnum">{fmtMicro(chain.factoriesTotal)}</p>
              <p className="fine">
                Across {chain.factories.length} factory {chain.factories.length === 1 ? 'app' : 'apps'}: the curves&apos; ALGO, fees not swept yet and the account minimum
              </p>
            </article>
            <article className="st-w">
              <h3>Treasury</h3>
              {chain.treasury ? <p className="st-w-v tnum">{fmtMicro(chain.treasury.algo)}</p> : <p className="st-w-none">The buyback app names no treasury</p>}
              <p className="fine">The treasury&apos;s share of each buyback run</p>
            </article>
            <article className="st-w">
              <h3>Cashback pool</h3>
              {chain.rewards ? <p className="st-w-v tnum">{fmtMicro(chain.rewards.algo)}</p> : <p className="st-w-none">No rewards app is configured</p>}
              <p className="fine">{chain.rewards && (chain.rewards.apps?.length ?? 1) > 1 ? 'ALGO in the rewards apps (one per factory), for the posted weeks’ claims' : 'ALGO in the rewards app, for the posted weeks’ claims'}</p>
            </article>
            <article className="st-w">
              <h3>Buyback app</h3>
              <p className="st-w-v tnum">{fmtMicro(chain.buyback.algo)}</p>
              <p className="fine">Swept fees waiting for the next run</p>
            </article>
          </div>
          <div className="st-table-wrap">
            <table className="st-table">
              <caption className="st-sr">Factory apps</caption>
              <thead>
                <tr>
                  <th scope="col">Factory app</th>
                  <th scope="col" className="r">
                    Holds
                  </th>
                  <th scope="col">Consensus</th>
                  <th scope="col" className="r">
                    Online stake
                  </th>
                </tr>
              </thead>
              <tbody>
                {chain.factories.map((f) => (
                  <tr key={f.appId}>
                    <td>
                      <AppId id={f.appId} />
                      {f.appId === current && <span className="badge st-badge">current</span>}
                    </td>
                    <td className="r tnum">{fmtMicro(f.algo)}</td>
                    <td>{f.online ? `Online${f.incentiveEligible ? ', eligible for block rewards' : ', not eligible for block rewards'}` : 'Offline: not staking'}</td>
                    <td className="r tnum">{f.online ? fmtMicro(f.stake) : 'none, offline'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="fine">Read from an Algorand node {fmtStamp(chain.at)}; refreshed at most every 5 minutes.</p>
        </>
      )}

      <h3 className="st-verify-t">Check it yourself</h3>
      <dl className="st-verify">
        <div>
          <dt>Factory apps</dt>
          <dd>
            {apps.factories.map((id, i) => (
              <span key={id}>
                {i > 0 && ', '}
                <AppId id={id} />
              </span>
            ))}
          </dd>
        </div>
        <div>
          <dt>Buyback app</dt>
          <dd>
            <AppId id={apps.buyback} />
          </dd>
        </div>
        <div>
          <dt>Rewards app</dt>
          <dd>{apps.rewards ? <AppId id={apps.rewards} /> : 'not configured'}</dd>
        </div>
        <div>
          <dt>Treasury</dt>
          <dd>{chain?.treasury ? <Address address={chain.treasury.address} /> : 'read from the buyback app when the node answers'}</dd>
        </div>
      </dl>
      <p className="fine">
        Every number on this page is computed from on-chain events indexed by Qwoop&apos;s{' '}
        <a href={INDEXER_SOURCE} target="_blank" rel="noreferrer">
          open-source indexer
        </a>
        . {NETWORK === 'localnet' ? 'This is a local network: the ids have no public explorer.' : 'The ids open on a public explorer.'}
      </p>
    </section>
  )
}
