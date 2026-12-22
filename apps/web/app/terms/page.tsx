import * as C from '@qwoop/curve'
import type { Metadata } from 'next'
import Link from 'next/link'
import { VestingNote } from '@/components/VestingNote'

export const metadata: Metadata = {
  title: 'Terms',
  description: 'The terms of using the Qwoop site and the rules its contracts follow.',
}

// the Window's per-wallet cap (also the creator's first-buy cap), from the same math the contract
// runs, written out in full (329.828901): a rounded figure would be just above the cap
const CAP = (Number(C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)) / 1e6).toString()
const RULES = 'https://github.com/qwoopfun/qwoop/blob/main/docs/RULES.md'
const SECURITY = 'https://github.com/qwoopfun/qwoop/blob/main/SECURITY.md'

/** The terms. Every number comes from docs/RULES.md; the operator details are still to be filled in. */
export default function TermsPage() {
  return (
    <main className="wrap narrow doc">
      <Link href="/" className="back">
        ‹ Launches
      </Link>
      <header className="page-head">
        <h1>Terms</h1>
      </header>
      <p className="draft" role="note">
        Draft. Not legal advice. To be reviewed before launch.
      </p>
      <p className="lead">
        By using this site you agree to these terms. Short version: Qwoop is a website in front of immutable contracts on Algorand. You keep your keys, you make your own decisions, and any token can go to zero.
        Please also read the <Link href="/risks">risks</Link>.
      </p>

      <h2>1. What Qwoop is</h2>
      <p>
        Qwoop is a website and an API that help you launch and trade tokens through a set of smart contracts on Algorand. The site is run by the Qwoop team, the people behind nextry. The
        contracts run on chain on their own: the site does not hold your funds and cannot change what the contracts do.
      </p>

      <h2>2. No custody, no admin</h2>
      <ul>
        <li>Your keys never leave your wallet. Every transaction is signed by you, in your wallet.</li>
        <li>The contracts have no update, no delete and no admin key that can move funds, pause trading or change fees. Changing a rule means deploying a new version; the old one keeps its rules.</li>
        <li>
          Some accounts do hold keys (the deployer, the treasury, the node operator, the rewards poster and guardian, the keeper and the fee sponsor). None of them can move what users are owed. What each can and
          cannot do is listed in <a href={SECURITY} rel="noreferrer">SECURITY.md</a>.
        </li>
      </ul>

      <h2>3. The rules the contracts follow</h2>
      <p>
        A summary. The full rules, with every number, are in <a href={RULES} rel="noreferrer">docs/RULES.md</a>, and the open-source code is the final word.
      </p>
      <ul>
        <li>
          <b>The token.</b> 1,000,000,000 tokens with 6 decimals, all created by the contract at launch. The ASA&apos;s manager, reserve, freeze and clawback are empty: nobody can freeze, claw back or mint more.
          Launching costs 10 ALGO plus the chain&apos;s minimum balances.
        </li>
        <li>
          <b>The Window.</b> For the first 10 rounds (~28 seconds) buys are deposits, capped at {CAP} ALGO per wallet (the cost of 2% of the supply on the fresh curve). The creator cannot deposit. When it closes,
          all deposits go in as one buy, on the curve as the launch left it (after the creator&apos;s first buy, if any), and every depositor gets the same price, pro rata. Deposits above what the curve can fill are refunded pro rata.
        </li>
        <VestingNote>
          <li>
            <b>Window vesting (v2 factory).</b> On launches made on the v2 factory, a depositor&apos;s share unlocks 25% at the block where the Window settles and the rest linearly, by block time, over the next
            48 hours (172,800 seconds). Amounts are rounded down, and the whole share is unlocked at the end. A sell on the curve, or a claim of the token after graduation, can use only the unlocked part, and a
            claim can be repeated as more unlocks. The refund share, if any, is paid in full when the share is first claimed. Launches on the 1.1 factory, $QWOOP included, have no Window vesting.
          </li>
        </VestingNote>
        <li>
          <b>The curve.</b> A constant-product bonding curve with 16,000 virtual ALGO. It completes at 40,000 real ALGO, after 71.43% of the supply is sold. Rounding always favours the curve.
        </li>
        <li>
          <b>Fees.</b> 1% on every buy and sell on the curve: 60% to the creator, 30% to the platform, 10% to the token&apos;s own liquidity fund. The platform share and the launch fee go to the buyback contract: 20%
          to the treasury, 80% buys $QWOOP and locks it forever in a vault with no way out (buy and burn).
        </li>
        <li>
          <b>The creator.</b> The creator may make a first buy inside the launch transaction, before the Window opens: on the fresh curve, starting at the start price, with the normal 1% fee, from 0.1 to {CAP}
          ALGO, so at most 2% of the supply. Those tokens are locked until graduation, when they unlock in full. If the curve fills but does not graduate, they can be sold when sells reopen; if the curve never
          fills, they stay locked permanently. The creator cannot change anything, pause trading or touch the liquidity.
        </li>
        <li>
          <b>Graduation.</b> When the curve completes, anyone can graduate the token to a Tinyman v2 pool at exactly the curve&apos;s final price. The LP tokens stay in the contract forever, so the liquidity can
          never be pulled. The curve&apos;s leftover tokens (~8.16% of the supply) are locked forever. After graduation, part of the pool fees the locked liquidity earns can be harvested: the ALGO goes half to the
          creator and half to the platform, the tokens are burned.
        </li>
        <li>
          <b>If graduation never comes.</b> If a complete curve has not graduated within 30 days, sells open again on the curve at the curve price, with the same 1% fee. Buys stay closed.
        </li>
        <li>
          <b>Fee rebate.</b> Each week, traders can get back part of the platform fee they paid, capped at half of it, paid only from the consensus rewards the factory&apos;s ALGO earned online. The list is published
          as a Merkle root that goes live after a 48 hour challenge period. The amount depends on the network and can be zero; it is never promised.
        </li>
        <li>
          <b>Network fees.</b> Qwoop&apos;s fee sponsor pays the network fee of most transactions the site builds, within daily caps. Past the cap, you pay it.
        </li>
      </ul>

      <h2>4. Your part</h2>
      <ul>
        <li>You are old enough to make a binding agreement where you live, and using Qwoop is legal for you there. You are responsible for your taxes.</li>
        <li>You decide what to launch and what to trade. Nothing on the site is investment, financial, legal or tax advice, and Qwoop makes no promise about any price.</li>
        <li>You do not use Qwoop to impersonate a person, project or token, to defraud anyone, or to break someone else&apos;s rights.</li>
        <li>You keep your wallet, keys and recovery phrase safe. Transactions on Algorand cannot be reversed.</li>
      </ul>

      <h2>5. What users post</h2>
      <p>
        Token names, tickers, images, launch notes, theses and calls come from users, not from Qwoop. What is on chain cannot be changed or removed by anyone. The site may mark tokens (for example &quot;Not the
        official USDC&quot;) and may hide calls or images that break these terms; hidden calls stay in a public moderation log.
      </p>

      <h2>6. No warranty</h2>
      <p>
        The site, the API and the contracts are provided as they are, without any warranty. They have not been audited by an outside firm. The site can be down or show stale numbers while the contracts keep
        working. To the extent the law allows, the operator is not liable for losses from trading, from token prices, from bugs, from the Algorand network, or from third parties such as Tinyman and wallets.
      </p>

      <h2>7. Open source</h2>
      <p>
        The code is open source under the MIT license, at <a href="https://github.com/qwoopfun/qwoop" rel="noreferrer">github.com/qwoopfun/qwoop</a>. Anyone can read it and check the contracts on chain against it.
      </p>

      <h2>8. Changes and contact</h2>
      <p>
        These terms can change; the date of the current version will be shown here. The rules inside a deployed contract cannot change. Governing law: the laws of Romania, where the team is based. Contact:{' '}
        <a href="https://x.com/qwoopfun" rel="noreferrer">@qwoopfun</a> on X or <a href="https://t.me/qwoopfun" rel="noreferrer">Telegram</a>. Security reports: privately, as described in <a href={SECURITY} rel="noreferrer">SECURITY.md</a>.
      </p>
    </main>
  )
}
