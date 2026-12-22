import * as C from '@qwoop/curve'
import type { Metadata } from 'next'
import Link from 'next/link'
import { REF_LEVELS } from '@/lib/referral'
import './whitepaper.css'

export const metadata: Metadata = {
  title: 'Whitepaper',
  description:
    'How Qwoop works, in technical detail: the Window, the bonding curve, graduation to Tinyman v2 with the LP locked forever, every fee and where it goes, the buyback and burn, the cashback, locks, limit orders, $QWOOP governance, the keys that exist and the known issues. Only what is live on Algorand mainnet.',
}

// Every curve number below is computed from packages/curve, the same integer math the contracts are
// tested against; the rest comes from docs/RULES.md, SECURITY.md and the live deploy records.
const MICRO = 1_000_000
const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const n = (v: number, d = 0) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
const algo = (micro: bigint, d = 0) => n(Number(micro) / MICRO, d)
const SUPPLY = algo(P.supply)
const VIRTUAL = algo(P.virtualAlgo)
const TARGET = algo(P.targetAlgo)
const SOLD_PCT = n((Number(C.curveTokens(P)) / Number(P.supply)) * 100, 2)
const LEFT_PCT = n((Number(C.graduationReserve(P)) / Number(P.supply)) * 100, 2)
const END_FDV = algo((P.supply * (P.virtualAlgo + P.targetAlgo)) / C.graduationReserve(P))
const START_PRICE = n(Number(P.virtualAlgo) / Number(P.supply), 6)
const CAP = algo(C.windowWalletCap(P, F), 2)
const ROUNDS = C.WINDOW_ROUNDS.toString()
const WALLET_SHARE = `${Number(C.WINDOW_WALLET_SHARE_BPS) / 100}%`
const FEE = `${Number(F.feeBps) / 100}%`
const CREATOR = `${Number(F.creatorShareBps) / 100}%`
const PLATFORM = `${Number(F.platformShareBps) / 100}%`
const LIQUIDITY = `${(10_000 - Number(F.creatorShareBps) - Number(F.platformShareBps)) / 100}%`
const REWARD = algo(C.GRADUATION_REWARD)
const EXIT_DAYS = n(Number(C.EXIT_DELAY_SECONDS) / 86_400)

const GITHUB = 'https://github.com/qwoopfun/qwoop'
const src = (path: string) => `${GITHUB}/blob/main/${path}`
const lora = (kind: 'application' | 'asset' | 'account', id: string) => `https://lora.algokit.io/mainnet/${kind}/${id}`
const TREASURY = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
const TEAM = '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA'

const DEPLOYED = [
  { name: 'QwoopFactory', role: 'Launches, the Window, curves, graduation', kind: 'application', id: '3802288143', version: 'qwoop-factory/1.1', since: '6 Dec 2026' },
  { name: 'QwoopBuyback', role: 'Platform fees: 20% treasury, 80% buys $QWOOP to burn', kind: 'application', id: '3802287944', version: 'qwoop-buyback/1', since: '6 Dec 2026' },
  { name: 'QwoopRewards', role: 'Weekly cashback by Merkle claim', kind: 'application', id: '3802288052', version: 'qwoop-rewards/1', since: '6 Dec 2026' },
  { name: 'BurnVault', role: 'Holds burned tokens, no way out', kind: 'application', id: '3802287821', version: 'burn-vault/1', since: '6 Dec 2026' },
  { name: 'QwoopLocker', role: 'Time locks for any ASA', kind: 'application', id: '3816383772', version: 'qwoop-locker/2', since: '17 Dec 2026' },
  { name: 'QwoopOrders', role: 'Limit orders on Tinyman v2 pools', kind: 'application', id: '3816385589', version: 'qwoop-orders/2', since: '17 Dec 2026' },
  { name: '$QWOOP', role: 'The platform token, created by the factory', kind: 'asset', id: '3802719869', version: 'ASA', since: '6 Dec 2026' },
  { name: '$QWOOP/ALGO LP', role: 'Tinyman v2 LP token, held by the factory', kind: 'asset', id: '3802723409', version: 'ASA', since: '6 Dec 2026' },
  { name: 'Valar delegation', role: 'Keeps the factory online in consensus (Valar’s code)', kind: 'application', id: '3816773459', version: 'third party', since: '18 Dec 2026' },
] as const

const TOC = [
  ['abstract', 'Abstract'],
  ['problem', '1. The problem'],
  ['principles', '2. Design principles'],
  ['launch', '3. Launching a token'],
  ['window', '4. The Window'],
  ['curve', '5. The bonding curve'],
  ['graduation', '6. Graduation'],
  ['fees', '7. Fees and where they go'],
  ['burn', '8. Buyback and burn'],
  ['cashback', '9. Consensus and cashback'],
  ['terminal', '10. The Terminal'],
  ['orders', '11. Limit orders and locks'],
  ['governance', '12. Governance'],
  ['qwoop', '13. $QWOOP'],
  ['keys', '14. Keys and trust'],
  ['pq', '15. Post-quantum accounts'],
  ['verify', '16. Verification and testing'],
  ['issues', '17. Known issues'],
  ['risks', '18. Risks and what we never promise'],
  ['contracts', 'Appendix A. Contracts'],
  ['sources', 'Appendix B. Sources'],
] as const

/** /whitepaper: the technical description of Qwoop as it runs on mainnet. The PDF is printed from this page. */
export default function WhitepaperPage() {
  return (
    <main className="wp">
      <header className="wp-cover">
        <p className="wp-kicker">Whitepaper · version 1.0 · December 2026</p>
        <h1>Qwoop: fair launches and a trading Terminal on Algorand, with rules nobody can change</h1>
        <p className="wp-sub">
          A technical description of what runs on Algorand mainnet today: the contracts, the math, every fee and where it goes, the keys that exist and what they cannot do, and the problems we know about. Nothing
          here describes a plan as if it were live.
        </p>
        <div className="wp-actions">
          <a className="btn btn-brand" href="/qwoop-whitepaper.pdf" download>
            Download PDF
          </a>
          <Link className="btn btn-soft" href="/docs">
            Docs
          </Link>
          <a className="btn btn-soft" href={GITHUB} rel="noreferrer">
            Code
          </a>
        </div>
        <p className="wp-print-url">qwoop.fun/whitepaper</p>
      </header>

      <div className="wp-body">
        <nav className="wp-toc" aria-label="Contents">
          <p>Contents</p>
          <ol>
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ol>
        </nav>

        <article className="wp-main">
          <section id="abstract" className="wp-sec">
            <h2>Abstract</h2>
            <p>
              Qwoop is a token launchpad and a trading Terminal on Algorand, live on mainnet since 6 December 2026. A launch creates a token with no manager, freeze or clawback, opens with a {ROUNDS}-round Window in
              which every depositor pays one shared price, trades on a constant-product bonding curve and, once the curve completes, moves to a Tinyman v2 pool whose LP tokens the contract keeps forever. The Terminal
              trades any Algorand token with a Tinyman v2 or Pact pool. Limit orders, time locks for any token and $QWOOP governance sit next to them.
            </p>
            <p>
              Every contract is published without update or delete, and no key can move funds users deposit: curves, locked liquidity, locks, orders and burned tokens. Every fee a contract takes is fixed in its code and emitted as an ARC-28 event; the Terminal fee is the one set off chain, in
              the transaction the API builds and the user’s wallet shows before signing (§7). Where a mechanism has a limit, or a live contract has a known issue, this paper says so in the section that describes it.
            </p>
          </section>

          <section id="problem" className="wp-sec">
            <h2>1. The problem</h2>
            <p>Most of the damage in token launches does not come from bad code. It comes from three places:</p>
            <ul className="wp-list">
              <li>
                <b>The race at block zero.</b> Whoever lands first in the opening block buys at the lowest price and sells into everyone after. Bots win that race, so a fair start depends on not having one.
              </li>
              <li>
                <b>Powers left with the issuer.</b> An asset with a clawback or freeze address, a contract with an admin key, or liquidity whose LP tokens sit in a wallet can be taken back at any time. A promise not to
                use them is only a promise.
              </li>
              <li>
                <b>Fees nobody can see.</b> Taxes that change, fees routed to wallets, and platform shares that are described in a blog but not in code.
              </li>
            </ul>
            <p>Qwoop’s answer is to remove the race, remove the powers and put every fee in immutable code, then to say plainly what that still does not solve.</p>
          </section>

          <section id="principles" className="wp-sec">
            <h2>2. Design principles</h2>
            <ol className="wp-num">
              <li>
                <b>Immutable contracts.</b> Every approval program rejects any OnCompletion other than a plain call; every clear program is a constant <code>return 1</code>. A bug is not patched: a new version is
                deployed next to the old one, and the old one keeps working.
              </li>
              <li>
                <b>No key over user funds.</b> The curves, the locked LP, QwoopLocker, QwoopOrders and BurnVault have no admin. The one exception is cashback that has been earned and not yet claimed: a cashback root can reassign it,
                behind a 48-hour delay in which the guardian can cancel (§9). The keys that do exist, and what each can and cannot do, are listed in §14.
              </li>
              <li>
                <b>Everything on chain.</b> Every fee a contract takes is emitted as an ARC-28 event, and every payout can be traced to a transaction.
              </li>
              <li>
                <b>Same price at the start.</b> The Window (§4) replaces anti-snipe taxes with a single shared price.
              </li>
              <li>
                <b>Say the limit.</b> Every mechanism below states what it does not do.
              </li>
            </ol>
            <h3>How the pieces fit</h3>
            <p>
              <b>On chain:</b> six Qwoop apps (QwoopFactory, which holds every curve and every graduated LP; QwoopBuyback; QwoopRewards; BurnVault; QwoopLocker; QwoopOrders), the Valar delegation that puts the
              factory’s account online, and the third-party Tinyman v2 and Pact pools the tokens trade in. <b>Off chain:</b> the website, the API that reads the chain and builds unsigned transaction groups, the
              indexer behind it, the keeper that calls the public methods on time and posts cashback roots, and the fee sponsor. Users sign in their own wallet; nothing off chain holds their funds. Appendix A lists
              every app and asset.
            </p>
          </section>

          <section id="launch" className="wp-sec">
            <h2>3. Launching a token</h2>
            <p>One transaction group, signed by the creator, creates the token inside QwoopFactory:</p>
            <table className="wp-table">
              <tbody>
                <tr>
                  <th scope="row">Supply</th>
                  <td>{SUPPLY} tokens, 6 decimals, all created inside the contract</td>
                </tr>
                <tr>
                  <th scope="row">ASA roles</th>
                  <td>manager, reserve, freeze and clawback empty (zero address): nobody can mint, freeze or claw back</td>
                </tr>
                <tr>
                  <th scope="row">Metadata</th>
                  <td>name, ticker, URL and image chosen by the creator; ARC-3 or ARC-69, metadata hash fixed at creation</td>
                </tr>
                <tr>
                  <th scope="row">Launch fee</th>
                  <td>10 ALGO plus the minimum balances, paid to the platform fees (§7)</td>
                </tr>
                <tr>
                  <th scope="row">Creator’s first buy</th>
                  <td>
                    optional, inside the launch call, before the Window: from 0.1 to {CAP} ALGO including the fee, the cost of exactly {WALLET_SHARE} of the supply on the fresh curve. Locked until graduation.
                  </td>
                </tr>
              </tbody>
            </table>
            <p>
              The creator earns {CREATOR} of every curve fee and can claim it at any time. The creator cannot pause trading, change a fee, touch the liquidity or deposit in the Window. A token is addressed by its launch
              id (0, 1, 2 …) until its ASA id is known, because a new asset’s id only exists once its transaction is in a block.
            </p>
          </section>

          <section id="window" className="wp-sec">
            <h2>4. The Window</h2>
            <p className="wp-lead">Everyone who buys in the first ~28 seconds pays the same price.</p>
            <ol className="wp-num">
              <li>The Window lasts {ROUNDS} rounds from the launch round (~28 s at ~2.8 s per round).</li>
              <li>Inside it, a buy is a deposit: ALGO enters the contract and nothing is bought yet. Nothing can be sold, because the only tokens bought so far are the creator’s, and they are locked.</li>
              <li>
                One address can deposit at most {CAP} ALGO including the fee: the cost of {WALLET_SHARE} of the supply on the fresh curve. The creator’s address cannot deposit.
              </li>
              <li>When the Window closes, all deposits execute as one buy on the curve with the normal {FEE} fee. The first trade after the Window settles it, or anyone can call <code>settleWindow</code>.</li>
              <li>
                Each depositor receives <code>tokens bought × deposit / total deposits</code>, rounded down: the same price for every depositor, within one base unit.
              </li>
              <li>If the deposits are more than the curve can sell, the curve fills and the excess is refunded pro rata.</li>
            </ol>
            <p className="wp-honest">
              <b>What it does not solve.</b> The cap is per address, and nothing on chain stops one person, the creator included, from depositing from many wallets. That person still pays the same price as everyone else,
              so speed earns nothing, but the share is not limited to {WALLET_SHARE}. Showing wallets funded by the same source is planned, not live.
            </p>
            <p>
              The creator’s first buy happens before the Window on the fresh curve, so the creator pays a lower average price than the Window. After a full {WALLET_SHARE} first buy, the curve price is about 4% above the
              starting price when the Window settles. In exchange those tokens cannot be sold before graduation (one exception: the {EXIT_DAYS}-day exit in §6).
            </p>
          </section>

          <section id="curve" className="wp-sec">
            <h2>5. The bonding curve</h2>
            <p>After the Window, the token trades on a constant-product curve with a virtual ALGO reserve:</p>
            <pre className="wp-math">
              {`x · y ≥ k₀      x = V + R,   y = tokens left in the curve
V = ${VIRTUAL} ALGO (virtual),   R = real ALGO raised
spot price = x / y ALGO per token`}
            </pre>
            <div className="wp-facts">
              <div>
                <b>{START_PRICE}</b>
                <span>ALGO per token at the start ({VIRTUAL} ALGO fully diluted)</span>
              </div>
              <div>
                <b>{TARGET} ALGO</b>
                <span>of real ALGO completes the curve</span>
              </div>
              <div>
                <b>{SOLD_PCT}%</b>
                <span>of the supply sold by then; {LEFT_PCT}% left in the curve</span>
              </div>
              <div>
                <b>{END_FDV} ALGO</b>
                <span>fully diluted value at the final curve price</span>
              </div>
            </div>
            <p>
              All curve math is integer (<code>bigint</code>) and shared between the contract tests and the off-chain quotes (<a href={src('packages/curve')}>packages/curve</a>). Rounding always favours the curve. A
              solvency check runs after every call: when money comes in, the app must hold at least everything it owes above its minimum balance; when money goes out, the call may not leave the app shorter than it found
              it. A shortfall caused from outside (a change to minimum balances, for example) stops new money but never blocks anyone’s way out.
            </p>
            <p>Until graduation, holders have a balance inside the contract (a ~0.022 ALGO box, paid by the holder and returned when they sell everything) and can sell it on the curve at any time.</p>
          </section>

          <section id="graduation" className="wp-sec">
            <h2>6. Graduation</h2>
            <ul className="wp-list">
              <li>
                The trade that sells the last curve token marks the curve complete. Anyone can then graduate it in one group: bootstrap the Tinyman v2 pool and call <code>graduate</code>. The caller pays the pool bootstrap
                (~0.95 ALGO) and opt-ins and receives {REWARD} ALGO from the token’s liquidity fund.
              </li>
              <li>The pool address is computed by the contract from Tinyman’s pool template, exactly as Tinyman checks it. It is never taken from the caller.</li>
              <li>The pool receives all the real ALGO, as much of the liquidity fund as can be paired without moving the price down, and tokens at exactly the final curve price. There is no price jump.</li>
              <li>
                <b>The LP tokens stay in the factory forever.</b> No method can send them out.
              </li>
              <li>The curve’s remaining tokens go to BurnVault: at most ~8.16% of the supply, less when the liquidity fund is paired.</li>
              <li>Holders opt in and claim the ASA to their wallet. The creator’s first buy unlocks at the same moment, in full.</li>
            </ul>
            <h3>Harvest</h3>
            <p>
              Tinyman pays 0.25% of every swap to the pool’s liquidity, almost all of it the factory’s. Anyone can call <code>harvest</code>. It removes only the LP that fees added: the value of one LP token (√(reserve
              product) / LP issued) only grows with fees, and the contract keeps enough LP that the locked value never falls below what graduation locked. Of that growth 10% stays in the pool permanently. The ALGO that comes
              out goes half to the creator and half to the platform fees; the tokens go to BurnVault. A harvest must be called directly and alone in its group, so no swap can wrap it in the same group.
            </p>
            <h3>The exit if graduation never comes</h3>
            <p>
              If a complete curve is not graduated within {EXIT_DAYS} days (say, if Tinyman retired its validator), selling on the curve opens again at the curve price with the same fee, the creator’s locked tokens
              included. Buys stay closed, and graduation stays possible at any time.
            </p>
          </section>

          <section id="fees" className="wp-sec">
            <h2>7. Fees and where they go</h2>
            <p>Every fee is shown before the user signs. Contract fees are fixed in immutable code; the Terminal fee is set by the API and paid in a transaction the user’s wallet shows and signs. The table lists all of them.</p>
            <table className="wp-table wp-fees">
              <thead>
                <tr>
                  <th scope="col">Fee</th>
                  <th scope="col">Rate</th>
                  <th scope="col">Where it goes</th>
                  <th scope="col">Enforced by</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Curve buy or sell</td>
                  <td>{FEE}, rounded up</td>
                  <td>
                    {CREATOR} creator, {PLATFORM} platform fees, {LIQUIDITY} the token’s own liquidity fund (paired into its pool at graduation)
                  </td>
                  <td>QwoopFactory (immutable)</td>
                </tr>
                <tr>
                  <td>Launch</td>
                  <td>10 ALGO</td>
                  <td>platform fees</td>
                  <td>QwoopFactory (immutable)</td>
                </tr>
                <tr>
                  <td>Platform fees</td>
                  <td>n/a</td>
                  <td>QwoopBuyback: 20% to the treasury, 80% buys $QWOOP that goes to BurnVault (§8)</td>
                  <td>QwoopBuyback (immutable)</td>
                </tr>
                <tr>
                  <td>Terminal swap</td>
                  <td>1% Qwoop + the pool’s own fee (0.3% on Tinyman; set per pool on Pact)</td>
                  <td>
                    in the trader’s own transaction: {REF_LEVELS.map((l) => `${l.pct}%`).join(', ')} of the Qwoop fee to up to three referrers, 15% to the author of a liked call, the rest to the treasury (note{' '}
                    <code>qwoop/terminal-fee</code>)
                  </td>
                  <td>the API that builds the group; the wallet shows it before signing</td>
                </tr>
                <tr>
                  <td>Limit order fill</td>
                  <td>1%</td>
                  <td>the treasury, fixed when QwoopOrders was created</td>
                  <td>QwoopOrders (immutable)</td>
                </tr>
                <tr>
                  <td>Harvest after graduation</td>
                  <td>the pool’s fee growth</td>
                  <td>10% stays in the pool; ALGO half creator, half platform fees; tokens to BurnVault</td>
                  <td>QwoopFactory (immutable)</td>
                </tr>
              </tbody>
            </table>
            <p>
              The trader pays the same Terminal fee with or without a referral link or a liked call; those shares come out of Qwoop’s 1%. Qwoop pays the network fee of most transactions it builds, within daily caps, from a
              separate sponsor account that only signs its own fee transaction.
            </p>
          </section>

          <section id="burn" className="wp-sec">
            <h2>8. Buyback and burn</h2>
            <p>
              QwoopBuyback receives the platform fees and the launch fees. Anyone can call its <code>poke</code>: it pays the treasury a share fixed forever at deploy (20%) and spends the rest on $QWOOP, which it sends
              to BurnVault, an app with no method that sends anything out. One poke runs at most every 300 rounds (~14 minutes), each capped at the pool reserve × pool fee / 2 (0.15% at Tinyman’s 0.3%), and a poke must
              be called directly, with no other app call in its group. $QWOOP has graduated, so the buyback buys only on its Tinyman pool. Every burn is on the <Link href="/burn">Burn page</Link> with its transaction.
            </p>
            <p className="wp-honest">
              <b>Known issue.</b> On the live QwoopBuyback 1 the cap is read from the pool at poke time, so a buy in a separate group right before a poke can raise it and the poke can be sandwiched. Only the buyback’s own
              budget is exposed. The fix exists in code (QwoopBuyback 2) and is not deployed; see §17.
            </p>
          </section>

          <section id="cashback" className="wp-sec">
            <h2>9. Consensus and cashback</h2>
            <p>
              The ALGO waiting in the curves sits in the factory’s account. Since 18 December 2026 that account is online in Algorand consensus through a Valar delegation contract: participation keys can vote and propose
              blocks, and cannot move funds. The factory’s ALGO never goes to Valar; the delegation’s manager (today the treasury) pays Valar’s fee from its own account.
            </p>
            <p>
              Block rewards, and anything else above what the factory holds and owes, can be pushed by anyone to QwoopRewards with <code>sweepSurplus</code>. Each week that ALGO is split over the platform fees each
              trader paid on the curves, pro rata, each capped at 50% of the platform fee they paid (0.15% of their volume); what is over the cap goes to the buyback. A self-trade costs at least 0.4% of its volume,
              even for a creator trading their own token who gets the creator share back, and earns at most 0.15% in cashback, so wash trading loses.
            </p>
            <p>
              Payouts are claimed by Merkle proof. A poster key publishes a root over (address, cumulative total) and the hash of the published list. The contract checks the totals only: a root never allocates more than
              the app holds and does not owe, and the total never goes down. It does not compare each address with the previous root, so a root could move unclaimed cashback from one address to another. That is why every
              root waits 48 hours before it goes live, during which anyone can rebuild the list from public data and the guardian can cancel it.
            </p>
            <p className="wp-honest">
              <b>Trust.</b> The poster is a hot key on the keeper’s server and the guardian is the treasury. Both are trusted for the cashback, and only for the cashback. The amount depends on the network and on how much
              ALGO sits in the curves, and can be zero. It is a rebate on fees paid, never a return on holding anything.
            </p>
          </section>

          <section id="terminal" className="wp-sec">
            <h2>10. The Terminal</h2>
            <p>
              The <Link href="/market">Terminal</Link> trades every Algorand token with a Tinyman v2 or a Pact pool, not only Qwoop launches. When both pools are deep enough, a trade can be split between them. Tinyman
              and Pact are third-party AMMs; the user’s wallet signs every swap.
            </p>
            <ul className="wp-list">
              <li>
                <b>Checks before signing.</b> Before the wallet opens, the browser checks the whole group: every transaction the user signs has the user as sender (the only other one allowed is the fee sponsor’s zero-amount payment to itself), nothing rekeys or closes out, and only Qwoop’s apps and the token’s own pool are called.
                A Pact pool is checked on chain before a trade uses it.
              </li>
              <li>
                <b>Slippage.</b> A trade that would move more than the user’s setting is refused, not filled at a worse price.
              </li>
              <li>
                <b>Reserve watch.</b> The big pools are read every few minutes; if one looks drained, the site stops building buys into it.
              </li>
              <li>
                <b>Token facts.</b> Top holders with locked and unclaimed tokens counted to their owners, the creator’s share, a flag when an asset can be clawed back or frozen, and a mark on tokens whose name copies a
                well-known one.
              </li>
            </ul>
            <p>
              The checks that read a token’s risk from the chain are an open-source library (MIT) in the public repository: <a href={src('packages/asa-risk')}>packages/asa-risk</a>. It reports facts with their on-chain proof and
              gives no score.
            </p>
          </section>

          <section id="orders" className="wp-sec">
            <h2>11. Limit orders and locks</h2>
            <h3>QwoopOrders</h3>
            <p>
              Buy or sell orders on any Tinyman v2 (asset, ALGO) pool, held by an immutable app. Anyone can fill an order once the pool price meets it: the app derives the canonical pool itself, swaps with the order’s
              minimum (Tinyman refuses less, and the app checks again) and sends the owner everything the swap gives. The fill must be the only app call in its group. The owner can cancel at any time with no fee;
              orders expire after at most 30 days, and anyone can expire one to return it to its owner. Sell orders are refused for assets with a freeze or clawback address, or frozen by default.
            </p>
            <h3>QwoopLocker</h3>
            <p>
              Time locks for any ASA, LP tokens included, up to 10 years. Nobody can withdraw before the unlock time, and nobody but the owner ever; the owner can extend a lock, never shorten it. Assets with a clawback
              address, or frozen by default, are refused, because their issuer could take or freeze what is locked. Assets with a freeze address are accepted, and the page says
              so before a lock: the freeze account could freeze the locker’s holding, and withdrawals would fail until it is unfrozen. The tokens stay in the locker meanwhile. Every lock shows on its token’s page.
            </p>
          </section>

          <section id="governance" className="wp-sec">
            <h2>12. Governance</h2>
            <p>
              Vote power comes from $QWOOP locked in QwoopLocker. Votes are free wallet signatures over a hash of the full proposal, its rules and its snapshot, so the proposal cannot change under the votes and anyone can
              recount a result from the chain (<a href={src('packages/market/src/governance.ts')}>governance.ts</a>).
            </p>
            <pre className="wp-math">
              {`power = amount × durationFactor × warmupFactor
durationFactor: 0 with 30 days left on the lock, rising linearly to 1 at 360 days left
warmupFactor:   0 for a lock under 1 day old, rising linearly to 1 at 14 days old`}
            </pre>
            <table className="wp-table">
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Quorum</th>
                  <th scope="col">To pass</th>
                  <th scope="col">Extra</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Poll</td>
                  <td>5%</td>
                  <td>most votes, 2 to 5 options</td>
                  <td>n/a</td>
                </tr>
                <tr>
                  <td>Standard</td>
                  <td>10%</td>
                  <td>For above 50% of For + Against</td>
                  <td>n/a</td>
                </tr>
                <tr>
                  <td>Critical</td>
                  <td>20%</td>
                  <td>For at least 66.7% of For + Against</td>
                  <td>locks must run 30 days past the end; 7-day cooling-off</td>
                </tr>
              </tbody>
            </table>
            <p>
              The quorum is a share of all the vote power in the proposal’s snapshot; every option counts toward it, Abstain included, and Abstain does not count toward the majority. Votes last 3 to 14 days, with at most 5 open at once. The team can open a proposal; anyone else needs at least 1% of the supply locked, and their proposals are reviewed by the team before they open. There is no per-wallet cap:
              voting needs no KYC, so a cap would only invite splitting across wallets, and splitting never adds power.
            </p>
            <p className="wp-honest">
              <b>Advisory.</b> Votes are non-binding and nothing is enforced on chain. When the team acts on a passing vote, it posts the proof; the contracts themselves cannot be changed by any vote.
            </p>
          </section>

          <section id="qwoop" className="wp-sec">
            <h2>13. $QWOOP</h2>
            <p>
              $QWOOP (ASA <a href={lora('asset', '3802719869')}>3802719869</a>) was launched on 6 December 2026 through QwoopFactory, under the same rules as every token on Qwoop: {SUPPLY} tokens created inside the
              contract, no manager, freeze or clawback, the same Window and curve. It has graduated, and its Tinyman v2 LP is held by the factory forever.
            </p>
            <p>
              There was no pre-mine and no separate team allocation. The launch was opened from the team wallet (<a href={lora('account', TEAM)}>5PDMJT…2DRA</a>), which made the creator first buy any launch
              may make (§3): 329 ALGO on the fresh curve, for 19,950,740 $QWOOP, about 2% of the supply. The factory held those tokens until graduation; the team has since locked them in QwoopLocker until
              19 January 2027. As the launch’s creator, the team wallet earned the creator share of
              curve fees until graduation and receives half of the ALGO from each harvest of the locked LP (§7). The treasury has also bought $QWOOP on the market, each buy posted on Telegram with its transaction.
              Holdings and locks are public on the token’s page.
            </p>
            <p>What it does on the platform:</p>
            <ul className="wp-list">
              <li>80% of the platform fees buy $QWOOP and send it to BurnVault (§8).</li>
              <li>Locked $QWOOP gives vote power (§12). Locking gives vote power, not rewards.</li>
            </ul>
            <p>
              Every transaction the treasury signs is on the <Link href="/transparency">Transparency</Link> page, read from the chain, and every move out of it is posted on Telegram with its transaction. Locks of
              $QWOOP show on its token page. Nothing in this paper says anything about the price of $QWOOP.
            </p>
          </section>

          <section id="keys" className="wp-sec">
            <h2>14. Keys and trust</h2>
            <p>No key can update or delete an app, rekey an app account or move funds users deposited. These are the keys that exist today:</p>
            <table className="wp-table wp-keys">
              <thead>
                <tr>
                  <th scope="col">Role</th>
                  <th scope="col">Can</th>
                  <th scope="col">Cannot</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Deployer</td>
                  <td>create the apps; on QwoopBuyback 1, set the factory and the token once each (both used at launch)</td>
                  <td>anything else; nothing is left to set</td>
                </tr>
                <tr>
                  <td>Treasury (Falcon-1024)</td>
                  <td>receive 20% of new ALGO in QwoopBuyback and the QwoopOrders fee, both fixed at create, and the Terminal fee, which the trader’s own transaction pays</td>
                  <td>change a share, touch curves, LP, locks, orders or balances</td>
                </tr>
                <tr>
                  <td>Node operator (the treasury)</td>
                  <td>register the factory’s account for consensus, or take it offline; hand the role on</td>
                  <td>move ALGO or tokens</td>
                </tr>
                <tr>
                  <td>Cashback poster</td>
                  <td>post and cancel cashback roots (48 h before live); a root it posts could reassign earned, unclaimed cashback between addresses if the guardian missed the 48 hours</td>
                  <td>make a root live early, allocate more than the app holds</td>
                </tr>
                <tr>
                  <td>Cashback guardian (the treasury)</td>
                  <td>cancel a waiting root, retire the poster permanently</td>
                  <td>post roots or send ALGO</td>
                </tr>
                <tr>
                  <td>Keeper</td>
                  <td>call the public methods on time (settle, graduate, harvest, poke, sweep, fills, expiries)</td>
                  <td>anything a stranger could not also do, apart from the poster key it holds</td>
                </tr>
                <tr>
                  <td>Fee sponsor</td>
                  <td>pay the network fee of groups the API built, within daily caps</td>
                  <td>sign for users</td>
                </tr>
                <tr>
                  <td>API operator</td>
                  <td>an off-chain switch that stops the API building transactions or sponsoring fees</td>
                  <td>pause or change a contract: anyone can still call them directly</td>
                </tr>
              </tbody>
            </table>
            <p>
              Today one account, the treasury, holds the treasury, node operator and guardian roles. Moving them to separate accounts is planned, not done. The full table, with addresses, is in{' '}
              <a href={src('SECURITY.md')}>SECURITY.md</a>.
            </p>
            <h3>If qwoop.fun goes offline or is compromised</h3>
            <ul className="wp-list">
              <li>
                <b>API or website down.</b> Every contract keeps working. Anyone can call the public methods directly (settle, graduate, buy or sell on the curve, fill or expire an order, withdraw an unlocked lock) with any Algorand SDK; the ARC-56 specs are in the repository.
              </li>
              <li>
                <b>API compromised.</b> It could build a harmful group or a wrong Terminal fee. The browser checks every group before the wallet opens (§10), and the wallet shows what is signed. It cannot move funds
                held by the apps.
              </li>
              <li>
                <b>Website compromised.</b> The browser checks would be compromised too; the wallet’s own screen is then the last check. The contracts, and funds already in them, are unaffected.
              </li>
              <li>
                <b>Keeper down.</b> Settles, graduations, pokes and fills wait until someone calls them; anyone can. Cashback roots stop until it is back.
              </li>
              <li>
                <b>Tinyman, Pact or Valar fails.</b> Graduated tokens trade in Tinyman v2 pools and limit orders fill through them, so a Tinyman failure stops both. A Pact failure only removes Pact routes. If Valar
                stops, the factory’s account goes offline and earns no block rewards; its ALGO never leaves the factory.
              </li>
            </ul>
          </section>

          <section id="pq" className="wp-sec">
            <h2>15. Post-quantum accounts</h2>
            <p>
              Algorand supports Falcon-1024 accounts natively since go-algorand v5.0.0 (August 2026), and Pera offers them as Quantum accounts. Qwoop supports them end to end: a Falcon account can launch, trade, place
              orders, lock, sign in and vote, and the browser and API checks account for the Falcon fee (a minimum of 0.003 ALGO instead of 0.001). The treasury (
              <a href={lora('account', TREASURY)}>RIVA7I…5TYQ</a>) is a Falcon-1024 account.
            </p>
            <p className="wp-honest">
              <b>What that covers.</b> A Falcon account protects the account’s signatures. Algorand’s consensus still uses classical keys, with broad quantum resilience targeted by the end of 2027 on Algorand’s roadmap; nothing Qwoop does
              changes that. App accounts have no spending key at all, so there is no key there to break. Qwoop’s operational keys (poster, sponsor, keeper) are still classical Ed25519 hot keys, limited to
              what §14 lists.
            </p>
          </section>

          <section id="verify" className="wp-sec">
            <h2>16. Verification and testing</h2>
            <ul className="wp-list">
              <li>
                <b>Reproducible build.</b> The compiler is pinned; CI rebuilds the contracts on every push and fails if the committed TEAL changes.
              </li>
              <li>
                <b>On-chain check.</b> <code>node contracts/deploy/verify-mainnet.mjs</code> compares the code on chain with the build, checks the fixed wiring and that no app account is rekeyed.
              </li>
              <li>
                <b>Tests.</b> Every rule is tested offline (an emulator against <code>packages/curve</code>, property tests, and a money invariant checked after every call) and on LocalNet against Tinyman v2 deployed from
                its mainnet bytecode: the full lifecycle, attacks (a pool chosen by the caller, double graduation, griefing BurnVault, same-group sandwiches), immutability and solvency.
              </li>
              <li>
                <b>Reviews.</b> The code goes through regular internal security reviews, and every new contract is rehearsed privately on testnet before mainnet.
              </li>
            </ul>
            <p className="wp-honest">
              <b>No external audit.</b> No outside firm has audited the contracts. Tests can miss bugs. Reports go to the address in <a href={src('SECURITY.md')}>SECURITY.md</a>.
            </p>
          </section>

          <section id="issues" className="wp-sec">
            <h2>17. Known issues</h2>
            <p>Both are fixed in code in the public repository, tested on LocalNet, and not deployed: the fixed versions can only be wired to a new factory version.</p>
            <ol className="wp-num">
              <li>
                <b>A buyback poke can be sandwiched</b> (QwoopBuyback 1, app 3802287944). The spend cap is read from the pool at poke time; a buy in a separate group just before a poke raises it. Only the buyback’s own
                budget is exposed. Fixed in QwoopBuyback 2: a cap anchored to past pokes, a refusal when the spot price is more than 5% from a 10-minute average, no swap in the same group.
              </li>
              <li>
                <b>The cashback’s buyback share skips the 48-hour challenge</b> (QwoopRewards 1, app 3802288052). A root’s share for the buyback is paid when the root is posted, so a cancel cannot hold it back. It can only
                go to the buyback. Fixed in QwoopRewards 2, which holds it with its root.
              </li>
            </ol>
            <p>Mitigation today: frequent pokes, so little sits in the buyback at any time, and a guardian who checks every cashback root.</p>
          </section>

          <section id="risks" className="wp-sec">
            <h2>18. Risks and what we never promise</h2>
            <ul className="wp-list">
              <li>Any token can go to zero, including $QWOOP. Qwoop guarantees the rules in its contracts, not the value of any token.</li>
              <li>Immutable code cannot be fixed in place. A bug stays in the version that has it; users of that version are protected only by what the code already does.</li>
              <li>Qwoop depends on Algorand, Tinyman, Pact, Valar and the wallets, none of which it controls.</li>
              <li>The cashback depends on the network and can be zero. Locks give vote power, not rewards.</li>
              <li>No price, no return, no “100x”. Nothing in this paper is investment advice.</li>
            </ul>
            <p>
              More on the <Link href="/risks">Risks</Link> page and in the <Link href="/terms">Terms</Link>. Qwoop is built in public by a doxxed team of five; see <Link href="/about">About</Link>.
            </p>
          </section>

          <section id="contracts" className="wp-sec">
            <h2>Appendix A. Contracts on mainnet</h2>
            <table className="wp-table wp-apps">
              <thead>
                <tr>
                  <th scope="col">Component</th>
                  <th scope="col">Id</th>
                  <th scope="col">Version</th>
                  <th scope="col">Since</th>
                </tr>
              </thead>
              <tbody>
                {DEPLOYED.map((c) => (
                  <tr key={c.name}>
                    <td>
                      <b>{c.name}</b>
                      <span>{c.role}</span>
                    </td>
                    <td>
                      <a href={lora(c.kind, c.id)} rel="noreferrer">
                        <code>{c.id}</code>
                      </a>
                    </td>
                    <td>
                      <code>{c.version}</code>
                    </td>
                    <td>{c.since}</td>
                  </tr>
                ))}
                <tr>
                  <td>
                    <b>Treasury</b>
                    <span>Falcon-1024 account</span>
                  </td>
                  <td colSpan={3}>
                    <a href={lora('account', TREASURY)} rel="noreferrer">
                      <code className="wp-addr">{TREASURY}</code>
                    </a>
                  </td>
                </tr>
              </tbody>
            </table>
            <p>The deploy records, with every address, wiring parameter and code hash, are in <a href={src('contracts/deploy/deployments')}>contracts/deploy/deployments</a>.</p>
          </section>

          <section id="sources" className="wp-sec">
            <h2>Appendix B. Sources</h2>
            <ul className="wp-refs">
              <li>
                <a href={src('docs/RULES.md')}>docs/RULES.md</a>: every rule and number
              </li>
              <li>
                <a href={src('SECURITY.md')}>SECURITY.md</a>: the keys, the cashback trust model, the known issues
              </li>
              <li>
                <a href={src('README.md')}>README.md</a>: what is live and how to verify it
              </li>
              <li>
                <a href={src('packages/curve')}>packages/curve</a>: the curve and Window math
              </li>
              <li>
                <a href={src('contracts/smart_contracts')}>contracts/smart_contracts</a>: the contracts, in Algorand TypeScript
              </li>
            </ul>
            <p className="wp-fine">This paper describes the contracts as deployed. Where it and the code disagree, the code is what runs.</p>
          </section>
        </article>
      </div>
    </main>
  )
}
