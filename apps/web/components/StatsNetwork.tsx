import { fmtBps } from '@/lib/format'
import { CONSENSUS_DELEGATION, type HeldKind, type StatsResponse, fmtDate, fmtInt, fmtMicro, fmtStamp, shareBps } from '@/lib/stats'
import { Address, AppId } from './StatsChain'

const sumOf = (parts: readonly { kind: HeldKind; algo: string }[], kinds: readonly HeldKind[]) =>
  parts.filter((p) => kinds.includes(p.kind)).reduce((s, p) => s + BigInt(p.algo), 0n).toString()

/** "3 wallets" / "1 wallet". */
const plural = (n: number, one: string, many = `${one}s`) => `${fmtInt(n)} ${n === 1 ? one : many}`

/**
 * What Qwoop brings to Algorand (18 Dec): the ALGO it keeps online in consensus and holds in its
 * contracts, the network fees its sponsor paid, and the wallets that used it, Falcon-1024 ones
 * apart, all time and live, whatever the filters say. Each number says how it is counted, with the
 * accounts to check it against; the team's and the treasury's wallets are left out of the counts.
 */
export function StatsNetwork({ data }: { readonly data: StatsResponse | null }) {
  // an API from before 18 Dec has no network section: nothing to show
  if (data !== null && data.network === undefined) return null
  const net = data?.network ?? null
  const head = (
    <div className="st-sec-head">
      <h2 id="st-net-t">What Qwoop brings to Algorand</h2>
      <span className="st-pq-tag">All time, not affected by filters</span>
    </div>
  )
  if (net === null) {
    return (
      <section className={data === null ? 'st-net st-net-wait' : 'st-net'} id="algorand" aria-labelledby="st-net-t">
        {head}
        <p className="empty">{data === null ? 'Loading the numbers…' : 'The node or the counts did not answer; this section shows again on the next load.'}</p>
      </section>
    )
  }

  const { online, held, use } = net
  const isOnline = online.accounts.length > 0
  const factory = online.accounts[0]
  const curves = sumOf(held.parts, ['curves'])
  const orders = held.parts.some((p) => p.kind === 'orders') ? sumOf(held.parts, ['orders']) : null
  const other = sumOf(held.parts, ['buyback', 'cashback', 'locker'])
  const walletsBps = shareBps(use.falconWallets, use.wallets)
  const actionsBps = shareBps(use.falconActions, use.actions)
  const since = use.since ? fmtDate(use.since) : null
  const leftOut = use.excludedWallets > 0 ? `${plural(use.excludedWallets, 'team or treasury wallet')} left out` : 'No team or treasury wallet is configured to leave out'
  const delegation = isOnline ? CONSENSUS_DELEGATION : null

  return (
    <section className="st-net" id="algorand" aria-labelledby="st-net-t">
      {head}
      <p className="fine st-net-lead">
        ALGO kept online in consensus and held in Qwoop&apos;s contracts, network fees paid for users, and the wallets that use Qwoop, from the chain. {leftOut}.
      </p>

      <div className="st-facts st-net-grid">
        <article className="st-w">
          <div className="st-w-head">
            <h3>ALGO online in consensus</h3>
            {isOnline && <span className="st-live">Online</span>}
          </div>
          {isOnline ? <p className="st-w-v tnum">{fmtMicro(online.stake)}</p> : <p className="st-w-none">No Qwoop account is online right now</p>}
          <p className="fine">
            {factory ? (
              <>
                Factory app <AppId id={factory.appId} />
                {factory.incentiveEligible ? ', incentive-eligible' : ', not incentive-eligible'}
                {factory.voteLastValid ? `, keys valid to round ${fmtInt(Number(factory.voteLastValid))}` : ''}
              </>
            ) : (
              'Read live from the factory app accounts'
            )}
          </p>
        </article>

        <article className="st-w">
          <div className="st-w-head">
            <h3>ALGO held in Qwoop contracts</h3>
          </div>
          <p className="st-w-v tnum">{fmtMicro(held.total)}</p>
          <p className="fine">
            Bonding curves {fmtMicro(curves)}
            {orders !== null ? ` · limit orders ${fmtMicro(orders)}` : ''} · other apps {fmtMicro(other)}
          </p>
        </article>

        <article className="st-w">
          <div className="st-w-head">
            <h3>Network fees paid for users</h3>
          </div>
          {use.sponsored.groups > 0 ? <p className="st-w-v tnum">{fmtMicro(use.sponsored.fees)}</p> : <p className="st-w-none">No sponsored fees yet</p>}
          <p className="fine">{use.sponsored.groups > 0 ? `By Qwoop's fee sponsor, for ${plural(use.sponsored.groups, 'transaction group')}` : 'Qwoop’s fee sponsor pays the network fee of eligible groups'}</p>
        </article>

        <article className="st-w">
          <div className="st-w-head">
            <h3>Wallets that used Qwoop</h3>
          </div>
          {use.wallets > 0 ? <p className="st-w-v tnum">{fmtInt(use.wallets)}</p> : <p className="st-w-none">No wallet yet</p>}
          <p className="fine">Signed a curve trade, a Window deposit or a Terminal swap{since ? ` since ${since}` : ''}</p>
        </article>

        <article className="st-w">
          <div className="st-w-head">
            <h3>Post-quantum wallets</h3>
          </div>
          {use.falconWallets > 0 ? <p className="st-w-v tnum">{fmtInt(use.falconWallets)}</p> : <p className="st-w-none">No Falcon-1024 wallet yet</p>}
          <p className="fine">{walletsBps !== null ? `${fmtBps(walletsBps)} of those wallets signed with Falcon-1024` : 'Wallets that signed with Falcon-1024'}</p>
        </article>

        <article className="st-w">
          <div className="st-w-head">
            <h3>Actions signed by users</h3>
          </div>
          {use.actions > 0 ? <p className="st-w-v tnum">{fmtInt(use.actions)}</p> : <p className="st-w-none">No actions yet</p>}
          <p className="fine">{actionsBps !== null ? `${fmtInt(use.falconActions)} of them with Falcon-1024 (${fmtBps(actionsBps)})` : 'Trades, deposits and swaps users signed'}</p>
        </article>
      </div>

      <h3 className="st-verify-t">How we count</h3>
      <dl className="st-verify st-net-how">
        <div>
          <dt>ALGO online in consensus</dt>
          <dd>
            The online stake of each factory app account, its whole balance, read live from an Algorand node.
            {factory && (
              <>
                {' '}
                Account <Address address={factory.address} />.
              </>
            )}
            {delegation && (
              <>
                {' '}
                Its participation keys run on a {delegation.runner} node through delegation contract <AppId id={delegation.appId} />: the runner holds keys only, the ALGO stays in the
                contract.
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>ALGO held in Qwoop contracts</dt>
          <dd>
            The balance of each app account:{' '}
            {held.parts.map((p, i) => (
              <span key={`${p.kind}-${p.appId}`}>
                {i > 0 && ', '}
                {PART_NAME[p.kind]} <AppId id={p.appId} />
              </span>
            ))}
            . The curves&apos; ALGO is the same ALGO that is online, not added twice. The locker holds tokens, not ALGO.
          </dd>
        </div>
        <div>
          <dt>Network fees paid for users</dt>
          <dd>
            The fee of each group the sponsor carried, from its own ledger, paid as a 0 ALGO payment from
            {net.sponsor ? (
              <>
                {' '}
                <Address address={net.sponsor} />{' '}
              </>
            ) : (
              ' the sponsor account '
            )}
            to itself; that account's history shows every fee it paid, the team's included. A group sent but never confirmed stays counted. Fees users paid themselves are not counted.
          </dd>
        </div>
        <div>
          <dt>Wallets that used Qwoop</dt>
          <dd>
            Distinct wallets that signed a buy or sell on a bonding curve, a Window deposit or a swap built by the Qwoop Terminal (known by the qwoop/ note it writes on the transaction). Pool trades sent from other apps are not counted.
            Team and treasury wallets are left out of every count here.
          </dd>
        </div>
        <div>
          <dt>Post-quantum wallets</dt>
          <dd>
            Wallets that signed at least one of those actions with a Falcon-1024 signature (post-quantum), as the transaction on chain shows, such as Pera Quantum Accounts.
          </dd>
        </div>
        <div>
          <dt>Actions signed by users</dt>
          <dd>Those actions: one per trade, deposit or swap, each a transaction group the user signed. The other transactions in a group are not counted apart.</dd>
        </div>
      </dl>
      <p className="fine">Balances read from an Algorand node {fmtStamp(net.at)}; counts from the indexed chain data. Both refresh at most every 5 minutes.</p>
    </section>
  )
}

const PART_NAME: Record<HeldKind, string> = {
  curves: 'factory',
  orders: 'limit orders',
  buyback: 'buyback',
  cashback: 'cashback',
  locker: 'locker',
}
