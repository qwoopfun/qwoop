import * as C from '@qwoop/curve'
import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHero } from '@/components/PageHero'
import { VestingNote } from '@/components/VestingNote'
import { NETWORK } from '@/lib/api'
import { fmtAlgo } from '@/lib/format'
import { LOCKER_ON } from '@/lib/locker'
import { REF_LEVELS } from '@/lib/referral'
import './docs.css'

export const metadata: Metadata = {
  title: 'Docs',
  description:
    'How Qwoop works, step by step: wallets, the Terminal, launching a token, the Window, the curve, graduation to Tinyman v2, fees, the $QWOOP buyback and burn, referrals, locks, limit orders, governance, the Telegram bot and every contract id.',
}

// every number comes from the math the contracts run (packages/curve) or from docs/RULES.md
const MICRO = 1_000_000
const CAP = `~${Math.round(Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / MICRO)}`
const TARGET = fmtAlgo(Number(C.DEFAULT_PARAMS.targetAlgo) / MICRO)
const SUPPLY = (C.DEFAULT_PARAMS.supply / BigInt(MICRO)).toLocaleString('en-US')
const ROUNDS = C.WINDOW_ROUNDS.toString()
const FEE = `${Number(C.DEFAULT_FEES.feeBps) / 100}%`
const CREATOR = `${Number(C.DEFAULT_FEES.creatorShareBps) / 100}%`
const PLATFORM = `${Number(C.DEFAULT_FEES.platformShareBps) / 100}%`
const LIQUIDITY = `${(10_000 - Number(C.DEFAULT_FEES.creatorShareBps) - Number(C.DEFAULT_FEES.platformShareBps)) / 100}%`

const GITHUB = 'https://github.com/qwoopfun/qwoop'
const RULES = `${GITHUB}/blob/main/docs/RULES.md`
const SECURITY = `${GITHUB}/blob/main/SECURITY.md`
const QWOOP_ASA = '3802719869'

// the mainnet apps, from contracts/deploy/deployments/mainnet.json (immutable: these ids never change)
const MAINNET = [
  { name: 'QwoopFactory', what: 'Every launch, the Window, the curve and graduation', kind: 'application', id: '3802288143' },
  { name: 'QwoopBuyback', what: 'Takes the platform fees, pays the treasury 20%, buys and burns $QWOOP with 80%', kind: 'application', id: '3802287944' },
  { name: 'BurnVault', what: 'Holds burned tokens. No way out', kind: 'application', id: '3802287821' },
  { name: 'QwoopRewards', what: 'The weekly fee rebate', kind: 'application', id: '3802288052' },
  { name: 'QwoopLocker', what: 'Time locks for any token, up to 10 years', kind: 'application', id: '3816383772' },
  { name: 'QwoopOrders', what: 'Limit orders on Tinyman v2 pools', kind: 'application', id: '3816385589' },
  { name: '$QWOOP', what: 'The platform token, launched on Qwoop like any other', kind: 'asset', id: QWOOP_ASA },
  { name: '$QWOOP LP', what: 'The $QWOOP/ALGO Tinyman v2 LP token, held by the factory forever', kind: 'asset', id: '3802723409' },
  { name: 'Valar delegation', what: 'Keeps the factory online in consensus (Valar’s contract)', kind: 'application', id: '3816773459' },
  { name: 'Treasury', what: 'A post-quantum Falcon account', kind: 'account', id: 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ' },
] as const

// the three ways in, under the head
const QUICK = [
  { href: '/start', title: 'New to Algorand', line: 'A wallet, your first ALGO and a first swap, step by step' },
  { href: '/market', title: 'Trade', line: 'Any Algorand token with a funded pool' },
  { href: '/launch', title: 'Launch', line: 'A new token in one transaction, 10 ALGO' },
  { href: '/referral', title: 'Share', line: 'A part of the fee the traders you bring in pay' },
] as const

const explorer = (kind: string, id: string) => `https://allo.info/${kind}/${id}`
const short = (s: string) => (s.length > 20 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s)

const TOC = [
  ['start', 'Start here'],
  ['wallet', 'Your wallet'],
  ['terminal', 'Trading'],
  ['launch', 'Launching a token'],
  ['window', 'The Window'],
  ['curve', 'The curve'],
  ['fees', 'Fees'],
  ['graduation', 'Graduation'],
  ['burn', 'Buyback and burn'],
  ['rebate', 'Fee rebate'],
  ['referrals', 'Referrals'],
  ['call-rewards', 'Call rewards'],
  ['locks', 'Token locks'],
  ['orders', 'Limit orders'],
  ['vote', 'Governance'],
  ['profiles', 'Profiles'],
  ['telegram', 'Telegram bot'],
  ['api', 'Public API'],
  ['contracts', 'Contracts'],
  ['safety', 'Safety'],
  ['faq', 'FAQ'],
] as const

const COMMANDS = [
  ['/docs', 'this page, the rules, the risks and the code'],
  ['/links', 'site, X, Telegram and GitHub'],
  ['/ca', `the $QWOOP asset id (${QWOOP_ASA})`],
  ['/buy', '$QWOOP on qwoop.fun'],
  ['/chart', 'the chart on DEX Screener'],
  ['/burn', 'how much of the supply is burned'],
  ['/launch', 'launch your own token'],
  ['/roadmap', 'what we build next'],
  ['/bug', 'report a bug to the team'],
] as const

const FAQ = [
  ['Why can’t I sell during the Window?', 'Nothing has been bought yet. Inside the Window a buy is a deposit, and all deposits fill together as one buy when it closes. Selling opens right after.'],
  ['Where are my tokens before graduation?', 'Inside the contract, as your balance there. You can sell them on the curve at any time. After graduation you opt in to the token and claim it to your wallet.'],
  ['Can the team change a contract or pull the liquidity?', 'No. The contracts have no update, no delete and no admin key that moves funds, and the LP tokens stay in the contract forever. A new rule means a new contract next to the old one.'],
  ['Why does my wallet ask me to opt in?', 'Algorand needs an account to opt in before it can hold a token. It costs 0.1 ALGO of minimum balance, which comes back if you opt out later.'],
  ['Who pays the network fee?', 'We do, on most trades, within daily caps. The site shows it before you sign.'],
  ['Have the contracts been audited?', 'Not by an outside firm. They are tested hard (unit, property and attack tests on LocalNet) and the tests are public, but tests can miss bugs.'],
  ['Is this the official $QWOOP?', `Only asset id ${QWOOP_ASA}. Any other id with the same name is a copy.`],
  [
    'Why isn’t my token on DEX Screener or Tinyman yet?',
    'Before graduation a Qwoop token trades only on its bonding curve, inside the Qwoop contract. There is no Tinyman pool yet, and on Algorand DEX Screener lists Tinyman pools, so the token shows on qwoop.fun and nowhere else. When the curve fills, the liquidity moves to a Tinyman v2 pool, permanently locked, and DEX Screener can pick it up from its first trades there. A logo and links on DEX Screener are set on DEX Screener itself.',
  ],
  [
    'Why does my token have no verified badge?',
    'The blue check in Pera is Pera’s own asset verification: the creator asks Pera for it, and Qwoop has no say. On Qwoop, a creator can ask the team to check the project by hand at /verify; an approved token shows “Verified by Qwoop”.',
  ],
] as const

/** /docs: the whole of Qwoop on one page, with a contents rail. */
export default function DocsPage() {
  return (
    <main className="dc">
      <PageHero
        art="docs"
        kicker="Docs"
        title="Everything about Qwoop, in one place"
        sub="How to trade, how to launch, where every fee goes and which contract does what. Plain words, numbers straight from the contracts."
        figures={[
          { k: 'Fee per trade', v: FEE, note: `${CREATOR} creator · ${PLATFORM} platform · ${LIQUIDITY} liquidity` },
          { k: 'The Window', v: `${ROUNDS} rounds`, note: `one price for all, up to ${CAP} ALGO a wallet` },
          { k: 'Graduation at', v: `${TARGET} ALGO`, note: 'then a Tinyman v2 pool' },
          { k: 'Mainnet ids', v: String(MAINNET.length), note: 'apps, assets and accounts, listed below' },
        ]}
      />
      <ul className="mh-cards dc-cards" aria-label="Start with">
        {QUICK.map((q) => (
          <li key={q.href} className="mh-card">
            <h3>
              <Link href={q.href}>
                {q.title} <span aria-hidden="true">→</span>
              </Link>
            </h3>
            <p className="fine">{q.line}</p>
          </li>
        ))}
      </ul>

      <div className="dc-body">
        <nav className="dc-toc" aria-label="On this page">
          <p>On this page</p>
          <ol>
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ol>
        </nav>

        <article className="dc-main">
          <section id="start" className="dc-sec">
            <h2>Start here</h2>
            <p>
              Qwoop is two things on Algorand. The <b>Terminal</b> trades every token that has a funded Tinyman v2 or Pact pool, not only ours. The <b>launchpad</b> creates new tokens where everyone who buys in the first ~28 seconds pays
              the same price, so bots have nothing to race for.
            </p>
            <p>
              The rules live in immutable contracts: no update, no delete, no admin key. Nobody can do more than the contracts allow, and that includes us. All the code is on <a href={GITHUB}>GitHub</a>.
            </p>
            <p>
              This page is the how-to. The math, the trust model and the known issues are in the <Link href="/whitepaper">whitepaper</Link>.
            </p>
          </section>

          <section id="wallet" className="dc-sec">
            <h2>Your wallet</h2>
            <ol className="dc-steps">
              <li>
                <b>Get Pera or Lute.</b> Both work on phone and desktop. Pera&apos;s Falcon (post-quantum) accounts work too.
              </li>
              <li>
                <b>Connect.</b> Tap Connect at the top of any page and approve in the wallet. Qwoop never sees your keys.
              </li>
              <li>
                <b>Keep a little ALGO.</b> Each token you hold needs 0.1 ALGO of minimum balance. We pay the network fee on most trades.
              </li>
            </ol>
            <p className="dc-tip">Before your wallet opens, your browser checks every transaction: the sender is you, no rekey, no close-out, only Qwoop&apos;s apps and the token&apos;s own pool.</p>
          </section>

          <section id="terminal" className="dc-sec">
            <h2>Trading in the Terminal</h2>
            <p>
              The <Link href="/market">Terminal</Link> lists every Algorand token with a Tinyman v2 or a Pact pool, and can split a trade between both when both are deep enough: real logos, charts in USD or ALGO, top holders with the reserve kept apart, and a flag when a token&apos;s settings allow a
              clawback or a freeze.
            </p>
            <div className="dc-facts">
              <div>
                <b>0.3%</b>
                <span>Tinyman&apos;s pool fee (Pact sets its own per pool)</span>
              </div>
              <div>
                <b>1%</b>
                <span>Qwoop&apos;s Terminal fee, buy or sell</span>
              </div>
              <div>
                <b>{FEE}</b>
                <span>on the curve of a Qwoop launch</span>
              </div>
            </div>
            <p>
              Every fee is shown before you sign. The 1% Qwoop fee is paid inside your own transaction: shares go to referrers and to the author of a call you liked (below), and the rest to the treasury, with the note{' '}
              <code>qwoop/terminal-fee</code>. Set your slippage in the swap panel; a trade that would move more than that is refused, not filled at a worse price.
            </p>
          </section>

          <section id="launch" className="dc-sec">
            <h2>Launching a token</h2>
            <ol className="dc-steps">
              <li>
                <b>Pick a name, a ticker and an image</b> on the <Link href="/launch">Launch</Link> page.
              </li>
              <li>
                <b>Pay 10 ALGO plus the minimum balances</b>, in one transaction. All {SUPPLY} tokens are created inside the contract. Manager, freeze and clawback stay empty permanently: nobody can mint, freeze or take tokens.
              </li>
              <li>
                <b>Make your first buy, if you want</b>, in the same transaction: before the Window, from the start price, at most 2% of the supply. It stays locked until graduation.
              </li>
              <li>
                <b>Set your links.</b> As the creator you add the token&apos;s website, X, Telegram and Discord from its page, and fill Pera&apos;s verification forms from there too.
              </li>
            </ol>
            <p>The creator earns {CREATOR} of every curve fee and can claim it at any time. The creator has no other power: no pause, no fee change, no access to the liquidity.</p>
          </section>

          <section id="window" className="dc-sec">
            <h2>The Window</h2>
            <p className="dc-lead">Everyone who buys in the first ~28 seconds pays the same price.</p>
            <ul className="dc-list">
              <li>
                It lasts {ROUNDS} blocks from the launch (~28 s). Inside it, a buy is a <b>deposit</b>: nothing is bought yet.
              </li>
              <li>
                One wallet can deposit up to <b>{CAP} ALGO</b>, the cost of 2% of the supply. The creator cannot deposit.
              </li>
              <li>When it closes, all deposits fill as one buy with the normal {FEE} fee, and each depositor gets a share in proportion to their deposit. Same price for all.</li>
              <li>If deposits are more than the curve can sell, the curve fills and the rest is refunded in proportion.</li>
            </ul>
            <VestingNote>
              <p className="dc-tip">
                Launches on Qwoop&apos;s v2 factory vest their Window shares: 25% unlocks when the Window settles and the rest unlocks linearly over the next 48 hours. Launches on the earlier factory, $QWOOP included, hand out
                the whole share at once. Each token page says which applies.
              </p>
            </VestingNote>
            <p className="dc-honest">What it does not solve: the cap is per address, and nothing on chain stops one person from depositing from many wallets. They still pay the same price as everyone else, so speed earns nothing.</p>
          </section>

          <section id="curve" className="dc-sec">
            <h2>The curve</h2>
            <p>
              After the Window, trading runs on a bonding curve (constant product with 16,000 virtual ALGO). The starting market cap is 16,000 ALGO, and the curve completes at <b>{TARGET} ALGO</b> of real ALGO, after selling
              71.43% of the supply.
            </p>
            <p>Until graduation your tokens are a balance inside the contract. Rounding always favours the curve, and a solvency check runs after every call, so the contract always holds what it owes.</p>
          </section>

          <section id="fees" className="dc-sec">
            <h2>Fees</h2>
            <div className="dc-split" role="img" aria-label={`${FEE} curve fee: ${CREATOR} creator, ${PLATFORM} platform, ${LIQUIDITY} liquidity`}>
              <span style={{ flexGrow: 60 }}>Creator {CREATOR}</span>
              <span style={{ flexGrow: 30 }}>Platform {PLATFORM}</span>
              <span style={{ flexGrow: 10 }}>{LIQUIDITY}</span>
            </div>
            <p>
              Every buy and sell on the curve pays {FEE}: {CREATOR} to the creator, {PLATFORM} to the platform (the buyback below) and {LIQUIDITY} to the token&apos;s own liquidity fund, which goes into its Tinyman pool at
              graduation. Every fee a contract takes is logged on chain.
            </p>
          </section>

          <section id="graduation" className="dc-sec">
            <h2>Graduation</h2>
            <ul className="dc-list">
              <li>When the curve sells its last token, anyone can move the token to Tinyman v2, and gets 2 ALGO from the liquidity fund for doing it.</li>
              <li>The pool opens at exactly the price where the curve ended. No jump.</li>
              <li>
                <b>The LP tokens stay in the contract forever.</b> Liquidity can never be pulled.
              </li>
              <li>The curve&apos;s leftover tokens (~8.16% of the supply) go to the BurnVault.</li>
              <li>Holders opt in and claim the token to their wallet. The creator&apos;s first buy unlocks at the same moment.</li>
            </ul>
            <p className="dc-tip">If a completed curve cannot graduate within 30 days, selling on the curve opens again, so nobody is stuck.</p>
          </section>

          <section id="burn" className="dc-sec">
            <h2>Buyback and burn</h2>
            <p>
              The platform&apos;s share of the fees, and the 10 ALGO launch fees, go to <b>QwoopBuyback</b>, an immutable app. Anyone can trigger it. It pays the treasury 20% (team and running costs) and spends the other 80% on
              $QWOOP, which it sends to the <b>BurnVault</b>: a contract with no way out.
            </p>
            <p>
              It buys at most once every ~14 minutes and in small slices. Every burn is on the <Link href="/burn">Burn page</Link>, with its transaction.
            </p>
            <p className="dc-honest">
              Known issue: on the live buyback the slice size is read from the pool at the moment of the buy, so someone who buys right before it can make it bigger and sell into it. Only the buyback&apos;s own budget is
              exposed, never a user&apos;s funds. The fix is written and tested, not deployed: see the <Link href="/whitepaper#issues">whitepaper</Link>.
            </p>
          </section>

          <section id="rebate" className="dc-sec">
            <h2>Fee rebate</h2>
            <p>
              The ALGO waiting in the curves helps run Algorand and can earn block rewards. Whatever it earns goes back to traders each week, split by the platform fee each one paid, capped at half of it. It depends on the
              network and can be zero. It is a rebate, never yield.
            </p>
          </section>

          <section id="referrals" className="dc-sec">
            <h2>Referrals</h2>
            <p>
              Get your link on the <Link href="/referral">Referrals</Link> page. On every Terminal swap a trader you brought in makes, you get a part of the 1% Qwoop fee, paid to your wallet in the same transaction:
            </p>
            <div className="dc-facts">
              {REF_LEVELS.map((l) => (
                <div key={l.level}>
                  <b>{l.pct}%</b>
                  <span>{l.who}</span>
                </div>
              ))}
            </div>
            <p>The trader pays the same fee with or without a link. A trader stays with the first link they traded through. The page also has banners (16:9 and 1:1) to post with your link.</p>
          </section>

          <section id="call-rewards" className="dc-sec">
            <h2>Call rewards</h2>
            <p>
              Write a call on a token you hold. When someone likes it, every buy and sell they make of that token in the Terminal over the next 30 days pays you 15% of their Qwoop fee (0.15% of the trade), straight to your wallet, inside their own transaction.
            </p>
            <div className="dc-facts">
              <div>
                <b>15%</b>
                <span>of the Qwoop fee, to the call&apos;s author</span>
              </div>
              <div>
                <b>30 days</b>
                <span>from the like</span>
              </div>
              <div>
                <b>first like</b>
                <span>wins, when a trader liked several calls on one token</span>
              </div>
            </div>
            <p>
              The trader pays the same fee either way. You are paid only while you hold the token, never for likes on your own calls, and no more once the like is taken back. Shares under about 0.002 ALGO, or due to a wallet holding under 0.1 ALGO,
              stay in the Qwoop fee. Each payment carries the call&apos;s id in its note, so anyone can check it on chain.
            </p>
          </section>

          <section id="locks" className="dc-sec">
            <h2>Token locks</h2>
            {LOCKER_ON ? (
              <p>
                Anyone can lock tokens they hold in QwoopLocker, LP tokens included, until a date they pick, up to 10 years ahead. Nobody can unlock them before that date: not the owner, not Qwoop. The owner can push
                the date later, never earlier. Tokens with a clawback, or frozen by default, are refused, because their issuer could take or freeze what is locked. A token with a freeze address is accepted, with a warning: its issuer could freeze the locker&apos;s holding, and withdrawals would wait until it is unfrozen. Every lock shows on the token page.{' '}
                <Link href="/risks#locker">What a lock can and cannot guarantee</Link>
              </p>
            ) : (
              <p>
                Coming next: an immutable locker where anyone can lock tokens until a date, with vesting in tranches. Nobody will be able to unlock early, not even us. The team locks first. Follow it on the{' '}
                <Link href="/roadmap">roadmap</Link>.
              </p>
            )}
          </section>

          <section id="orders" className="dc-sec">
            <h2>Limit orders</h2>
            <p>
              On any token with a Tinyman v2 pool, place a buy or a sell at your price from the swap panel. The order waits in QwoopOrders, an immutable app, until the pool reaches your price, then anyone can fill it: the
              app finds the pool itself, refuses less than your minimum and sends you everything the swap gives.
            </p>
            <div className="dc-facts">
              <div>
                <b>1%</b>
                <span>when the order fills, to the treasury</span>
              </div>
              <div>
                <b>30 days</b>
                <span>at most; then anyone (normally our keeper) can expire it, which returns it to you</span>
              </div>
              <div>
                <b>free</b>
                <span>to cancel, at any time</span>
              </div>
            </div>
            <p>A sell order is refused for a token with a clawback or freeze, or frozen by default. A buy order spends at least 1 ALGO, and a sell order asks at least 1 ALGO back.</p>
          </section>

          <section id="vote" className="dc-sec">
            <h2>Governance</h2>
            <p>
              Lock $QWOOP in QwoopLocker to get vote power, then vote on the <Link href="/vote">Vote</Link> page with a free wallet signature. Power grows with the amount locked and the time left on the lock (it counts
              from 30 days left and is full at 360), and a new lock warms up over 14 days. Every vote and the snapshot behind it are public, so anyone can recount a result.
            </p>
            <p className="dc-tip">Votes are advisory: the team acts on the result and posts the proof, and no vote can change a contract. Locking gives vote power, not rewards.</p>
          </section>

          <section id="profiles" className="dc-sec">
            <h2>Profiles</h2>
            <p>
              Every wallet has a public profile. Connect and pick a name (3 to 20 letters, digits or underscores), a bio, a picture, a banner and your X, Telegram and website. Your name shows instead of the address
              everywhere on Qwoop.
            </p>
          </section>

          <section id="telegram" className="dc-sec">
            <h2>Telegram bot</h2>
            <p>
              In <a href="https://t.me/qwoopfun">t.me/qwoopfun</a>, @qwoop_bot posts every new launch, big buys, a roundup every 5,000 ALGO and every $QWOOP burn with the share of the supply burned. It also posts every buy and sell by the wallet that created a token, on Qwoop launches and on every other token in the Terminal, with how much of the supply it moved and, on a Qwoop launch, how much of what it bought it sold. A creator can also trade from other wallets, which no bot can see. Bruno, our community
              manager, answers questions and passes bugs to the devs. Commands:
            </p>
            <dl className="dc-cmds">
              {COMMANDS.map(([c, d]) => (
                <div key={c}>
                  <dt>{c}</dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section id="api" className="dc-sec">
            <h2>Public API</h2>
            <p>
              Every launch, trade, candle, holder and quote, and every token on the Terminal, as JSON at <b>api.qwoop.fun/v1</b>. Free, read only, no key: for bots, dashboards and apps. Every route is on the{' '}
              <Link href="/docs/api">API page</Link>. Moving off the Vestige API? Its asset, price, list, search, candle and protocol routes answer with the same fields at <b>api.qwoop.fun/vestige/v4</b>: see <Link href="/docs/vestige">migrating from Vestige</Link>.
            </p>
          </section>

          <section id="contracts" className="dc-sec">
            <h2>Contracts</h2>
            {NETWORK === 'mainnet' ? (
              <div className="dc-table">
                {MAINNET.map((c) => (
                  <a key={c.name} href={explorer(c.kind, c.id)} rel="noreferrer">
                    <b>{c.name}</b>
                    <span>{c.what}</span>
                    <code>{short(c.id)}</code>
                  </a>
                ))}
              </div>
            ) : (
              <p>The contract ids of this network are on the <Link href="/stats">Stats</Link> page.</p>
            )}
            <p>
              None of them can be updated or deleted. CI rebuilds the contracts from the public code and checks they match what runs on chain. The keys that do exist, and what each can and cannot do, are in{' '}
              <a href={SECURITY}>SECURITY.md</a>.
            </p>
          </section>

          <section id="safety" className="dc-sec">
            <h2>Safety</h2>
            <ul className="dc-list">
              <li>
                <b>Safety checks</b> on every launch: top 10 holders, the creator&apos;s share and their other launches. The badge says how many are over their limit, or that the token has too few holders to check.
              </li>
              <li>
                <b>Lookalikes</b>: a token copying a well-known name or ticker is marked &quot;Not the official …&quot;. Always check the asset id.
              </li>
              <li>
                <b>Reserve watch</b>: big pools are read every few minutes. If one looks drained, the site stops building buys into it.
              </li>
            </ul>
            <p className="dc-honest">Any token can go to zero. Qwoop guarantees the rules in its contracts, not the value of any token. Nothing here is investment advice.</p>
            <div className="dc-links">
              <Link href="/whitepaper">Whitepaper</Link>
              <Link href="/risks">Risks</Link>
              <Link href="/terms">Terms</Link>
              <a href={RULES}>Full rules</a>
              <a href={SECURITY}>Security</a>
              <a href={GITHUB}>Code</a>
            </div>
          </section>

          <section id="faq" className="dc-sec">
            <h2>FAQ</h2>
            <div className="dc-faq">
              {FAQ.map(([q, a]) => (
                <details key={q}>
                  <summary>{q}</summary>
                  <p>{a}</p>
                </details>
              ))}
            </div>
            <p className="dc-tip">
              Something else? Ask in <a href="https://t.me/qwoopfun">Telegram</a> or on <a href="https://x.com/qwoopfun">X</a>.
            </p>
          </section>
        </article>
      </div>
    </main>
  )
}
