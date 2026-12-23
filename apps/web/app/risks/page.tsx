import type { Metadata } from 'next'
import Link from 'next/link'
import { VestingNote } from '@/components/VestingNote'
import { LOCKER_ON } from '@/lib/locker'
import { ORDERS_ON } from '@/lib/orders'

export const metadata: Metadata = {
  title: 'Risks',
  description: 'What can go wrong when you launch or trade on Qwoop, in plain words.',
}

/** The risks, plainly. Every fact here comes from docs/RULES.md and the README. */
export default function RisksPage() {
  return (
    <main className="wrap narrow doc">
      <Link href="/" className="back">
        ‹ Launches
      </Link>
      <header className="page-head">
        <h1>Risks</h1>
      </header>
      <p className="lead">Read this before you launch or trade. Qwoop guarantees the rules written in its contracts, not the value of any token.</p>

      <h2>Tokens can go to zero</h2>
      <p>
        Anyone can launch a token on Qwoop in one transaction, and nobody checks it first. Most tokens like these lose most or all of their value, often within hours. Only put in what you can afford to lose
        completely. Prices, market caps, charts and leaderboard profits describe the past. They say nothing about what happens next.
      </p>

      <h2>Anyone can launch any name</h2>
      <p>
        Launching is permissionless: someone can launch a token called &quot;USDC&quot; or &quot;ALGO&quot; for a few ALGO, and the contracts cannot stop it. A token on Qwoop with a famous name is not that famous token.
        The site marks tokens whose ticker or name copies a well-known Algorand token as &quot;Not the official …&quot;, but the list is short and a clever lookalike can get past it. Always check the asset ID.
      </p>
      <p>
        The safety score counts a few facts read from the chain (the top 10 holders, the creator&apos;s share, the creator&apos;s other launches). It does not yet check whether several wallets belong to one person:
        one person can deposit from many wallets, the creator included. A high score is not a promise that a token is safe or honest.
      </p>

      <h2>No external audit</h2>
      <p>
        The contracts are open source and tested: unit tests, property tests on the curve math, and attack simulations on a local Algorand network running Tinyman v2&apos;s real code. No outside firm has
        audited them. Tests can miss bugs.
      </p>

      <h2>Immutable code: bugs cannot be patched</h2>
      <p>
        The contracts have no update, no delete and no admin key. That is what stops anyone, us included, from changing the rules or taking your funds. It also means a bug cannot be fixed in place. If one is
        found, a new version is deployed, and the old one keeps running exactly as it was written. Funds in an affected version could be stuck or lost.
      </p>

      <h2>Smart contracts and wallets</h2>
      <ul>
        <li>
          <b>Your wallet, your keys.</b> Qwoop never sees your keys or your recovery phrase and never asks for them. If they are stolen, nobody can reverse what the thief signs.
        </li>
        <li>
          <b>Read what you sign.</b> Before your wallet opens, the site checks every transaction it asks you to sign: the sender is you, no rekey, no close-out, only Qwoop&apos;s own apps and the token&apos;s Tinyman
          pool (or its Pact pool, checked on chain). Your wallet&apos;s screen is still the last word.
        </li>
        <li>
          <b>Tinyman.</b> After graduation a token trades on its Tinyman v2 pool, a separate set of contracts that Qwoop does not control. Tinyman v2 cannot be changed by anyone, Tinyman included: if a flaw
          were ever found in it, nobody could patch it, and the liquidity Qwoop locks there could not be moved out. Qwoop uses only Tinyman v2, never the older v1 pools. Our reserve watch reads the big
          pools and every Qwoop pool from the chain every few minutes. When the value behind each pool share falls without a matching withdrawal (what a drain looks like), the site marks that pool and stops
          building buys into it for 7 days; when several pools fall within an hour, it stops building buys into any Tinyman pool and holds graduations until that passes. Selling is never stopped. The watch
          can warn, but it cannot stop a drain on chain.
        </li>
        <li>
          <b>Tokens from anywhere.</b> The Market lists every token with a funded Tinyman v2 or Pact pool, whoever created it. Anyone can create a token and a pool. The flags show what the token&apos;s settings allow (a clawback can
          take tokens out of any wallet, a freeze can stop them moving), and &quot;Verified&quot; means the token is in Tinyman&apos;s verified list. Neither is a judgement of the token. Trades there pay Tinyman&apos;s 0.3%
          and a 1% Qwoop fee.
        </li>
        <li>
          <b>Pact.</b> A token with no Tinyman pool can trade on its Pact V2 pool instead (an ALGO pair weighted 50/50, with a pool fee of at most 1%). Pact is a separate set of contracts that Qwoop does not
          control, and unlike Tinyman v2 it can be changed: its factory, its vault and its pools can be upgraded by Pact&apos;s admin account, which, as we read the chain on 7 December 2026, signs with a single
          key, and we found no delay before an upgrade takes effect. Before your
          wallet opens, the site reads the pool from the chain and checks that Pact&apos;s factory made it for this token and that the ALGO goes only to Pact&apos;s vault; it cannot rule out a change Pact makes
          later. Our reserve watch reads Tinyman pools only, so it does not pause buys on Pact. Trades there pay the pool&apos;s fee and a 1% Qwoop fee.
        </li>
        <li>
          <b>Balances before graduation.</b> On the curve your tokens are a balance inside the Qwoop contract, not yet in your wallet. You move them to your wallet after the token graduates.
        </li>
      </ul>

      {/* QwoopLocker, when the build names it (lib/locker.ts) */}
      {LOCKER_ON && (
        <>
          <h2 id="locker">Token locks</h2>
          <p>
            Anyone can lock tokens they hold in QwoopLocker until a date they pick, up to 10 years ahead. The locker has no update, no delete and no admin key, so nobody can unlock tokens before the date: not
            the owner, not Qwoop. After the date, only the wallet that made the lock can withdraw it. A lock can be extended to a later date, never shortened. The date is checked against the time of the latest
            Algorand block, which can trail the clock by a few seconds. Each lock takes a small storage deposit (0.0317 ALGO today), returned with the tokens; the first lock of a token also pays 0.1093 ALGO once
            for the locker to hold that token, and that part stays with the locker.
          </p>
          <p>What a lock cannot guarantee:</p>
          <ul>
            <li>
              <b>Clawback and freeze.</b> The locker does not accept a token with a clawback address, which could take tokens out of the locker as out of any account, nor a token frozen by default. A
              freeze address can still freeze the locker&apos;s holding, and withdrawals fail until it is unfrozen. Qwoop launches have neither; the token page warns when a token has one.
            </li>
            <li>
              <b>Lost keys.</b> If the wallet that made a lock is lost, nobody can ever withdraw those tokens. When you withdraw, the site adds the opt-in to the token if your wallet left it.
            </li>
            <li>
              <b>Value.</b> A lock says only that those tokens cannot move before the date. A token with locks can still go to zero, and the same holder can sell any tokens they did not lock.
            </li>
            <li>
              <b>Bugs.</b> Like the other Qwoop contracts, the locker is tested but not audited by an outside firm, and it cannot be patched.
            </li>
          </ul>
        </>
      )}

      {ORDERS_ON && (
        <>
          <h2 id="orders">Limit orders</h2>
          <p>
            A limit order on a Terminal token waits in the QwoopOrders contract: the ALGO of a buy, or the tokens of a sell. It fills on the token&apos;s Tinyman v2 pool once the pool pays at least your
            price, the 1% Qwoop fee included, and the contract sends the result straight to your wallet. The contract has no update, no delete and no admin key. You can cancel an open order at any time and
            get everything back. Each order takes a small deposit (0.0481 ALGO today): 0.0381 for its storage comes back when it closes, and 0.01 pays whoever fills or expires it (it comes back if you cancel).
            An order lasts 1, 7 or 30 days.
          </p>
          <p>What a limit order cannot guarantee:</p>
          <ul>
            <li>
              <b>Filling.</b> Fills are best effort. Our bot fills an order once the pool pays its price, and anyone else may too. A price that touches yours for a moment, or moves fast, may pass without a fill.
              An order fills whole or not at all.
            </li>
            <li>
              <b>Buying into a crash.</b> A buy far under the price fills when the price gets there, whatever the reason. If the reason is a rug, you get the tokens at your price, and they can keep falling.
              That is why an order expires, 7 days by default. Our bot does not fill buys in a pool the reserve watch flagged, but anyone else can.
            </li>
            <li>
              <b>Clawback and freeze.</b> A token with a clawback or a freeze address could reach the tokens in the contract, so limit sells are off for it. Limit buys still work: the contract holds ALGO, and a
              cancel always pays it back.
            </li>
            <li>
              <b>Bugs.</b> Like the other Qwoop contracts, QwoopOrders is tested but not audited by an outside firm, and it cannot be patched.
            </li>
          </ul>
        </>
      )}

      <h2>How trades can surprise you</h2>
      <ul>
        <li>
          <b>The Window.</b> In the first 10 blocks (~28 seconds) a buy is a deposit. Every depositor gets the same price, but nobody knows that price until the Window closes. If deposits exceed what is left on the
          curve, the excess comes back to you pro rata. You cannot sell during the Window. The creator may buy first, in the launch transaction, on the fresh curve from the start price (at most 2% of the
          supply, locked until graduation); when they do, the Window&apos;s price is higher than theirs. At graduation those tokens unlock in full, with no vesting, and the creator can sell them. If the curve
          fills and does not graduate within 30 days, the creator can also sell them back to the curve.
        </li>
        <VestingNote>
          <li>
            <b>Window vesting.</b> On launches from the v2 factory, your Window share unlocks over time: 25% when the Window settles, right after it closes, and the rest linearly over the next 48 hours. A
            part that has not unlocked yet cannot be sold or moved to your wallet, whatever the price does in the meantime. Each token page shows whether its Window vests and, once you hold a share, how
            much of it is unlocked. Launches on the earlier factory, $QWOOP included, have no Window vesting.
          </li>
        </VestingNote>
        <li>
          <b>Slippage.</b> On the curve and on the pool, the price can move between the quote and the block. Your slippage limit caps how far; past it, the trade fails and nothing is spent.
        </li>
        <li>
          <b>Graduation.</b> When the curve fills, curve trading stops until someone graduates the token to Tinyman v2. If that never happens within 30 days, sells open again on the curve (buys stay closed).
        </li>
        <li>
          <b>The fee rebate is not yield.</b> It is paid only from the consensus rewards of the ALGO sitting in the curves. It depends on the network and can be zero. Each week&apos;s list goes live only after a 48 hour
          challenge period.
        </li>
        <li>
          <b>Network fees.</b> Qwoop pays the network fee of most trades, within daily caps. When the cap is reached you pay the fee yourself, a few thousandths of an ALGO.
        </li>
      </ul>

      <h2>Algorand itself</h2>
      <p>
        Everything runs on Algorand. The network can slow down, stall, or change its rules (fees, minimum balances). The contracts are written so that a change from outside stops new money coming in but never
        locks anyone&apos;s way out, but Qwoop cannot control the network.
      </p>

      <h2>The site can be down; the contracts keep working</h2>
      <p>
        This website and its API are ordinary servers. They can be slow, wrong for a few seconds (prices and balances come from our indexer and can lag the chain), or offline. The contracts do not depend on them:
        they keep running on chain, and anyone can call them with other Algorand tools.
      </p>

      <h2>No advice, your laws</h2>
      <p>
        Nothing on this site is investment, financial, legal or tax advice, and no one at Qwoop will tell you what to buy. You are responsible for following the laws where you live, including taxes. Read the{' '}
        <Link href="/terms">terms</Link> and the full <a href="https://github.com/qwoopfun/qwoop/blob/main/docs/RULES.md" rel="noreferrer">rules</a>.
      </p>
    </main>
  )
}
