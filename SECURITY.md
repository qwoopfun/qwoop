# Security

Qwoop's contracts are immutable once deployed: no update, no delete. No key can take user-deposited funds: the curves, the locked LP, QwoopLocker, QwoopOrders and BurnVault have no admin at all, and the factory's node operator only registers consensus keys, which cannot move funds. The one place where a key decides who gets paid is the traders' cashback (QwoopRewards), and its trust model is described exactly [below](#the-cashback-trust-model-qwooprewards). A bug cannot be patched in place, only replaced by a new version, so we would much rather hear about it privately and early.

## Reporting a vulnerability

Please **do not open a public issue**, and do not post details anywhere public.

1. **GitHub private vulnerability reporting** on this repository (Security tab, "Report a vulnerability"). This is the channel we prefer.
2. If you cannot use it, **email team@qwoop.fun**.
3. Only as a last resort, DM [@qwoopfun](https://x.com/qwoopfun) on X, and only to ask for a private channel: send no details there.

Tell us what you found, how to reproduce it, and what an attacker could do with it. We reply as fast as we can and credit you publicly if you want.

## Recognition

Every valid private report gets public credit in the published advisory, if you want it. A reward for a report is at the team's discretion, when the treasury allows it; there is no fixed amount and no guaranteed payment. Any reward we pay is announced with its transaction, like every other payment from the treasury.

What we look at most closely:

| Severity | What it means |
|---|---|
| Critical | funds can be stolen or locked for good (curves, LP, locks, orders, buyback, rewards, user balances) |
| High | funds can be locked for a while, a payout can be skewed, or the API can be made to build a harmful transaction |
| Medium and low | everything else with a real impact |

To qualify: report privately first, include a working proof (on LocalNet or testnet, never against mainnet funds), give us time to protect users before anything goes public, and don't take or keep any funds. Duplicates go to the first report. The [known issues](#known-issues-v1) below, problems in Algorand itself or in third-party apps (Tinyman, Pact, Valar, wallets, Nodely), phishing, and denial of service by volume are out of scope.

## Scope

| Area | Path | What matters most |
|---|---|---|
| QwoopFactory | `contracts/smart_contracts/qwoop_factory/` | the curves, the Window, graduation to Tinyman v2, the locked LP and its harvest, the 30-day exit, solvency of the global ledger, the consensus methods |
| QwoopFactory v2 (not deployed) | `contracts/smart_contracts/qwoop_factory_v2/` | the same, plus Window shares that vest (25% at the settlement, the rest over 48 h) |
| QwoopOrders | `contracts/smart_contracts/qwoop_orders/` | ALGO and tokens in open orders (`escrowedAlgo` and the per-asset holdings), `fill` on the canonical Tinyman v2 pool only and never below `minOut`, `cancel` and `expire`, the 1% fee |
| QwoopLocker | `contracts/smart_contracts/qwoop_locker/` | time locks for any ASA: nobody withdraws before `unlockAt`, nobody but the owner ever, the per-asset totals, the box and opt-in balances |
| QwoopRewards (v1 live, v2 not deployed) | `contracts/smart_contracts/qwoop_rewards/`, `qwoop_rewards_v2/` | weekly Merkle roots, the 48 h challenge, claims by proof, never paying out more than it holds |
| QwoopBuyback (v1 live, v2 not deployed) | `contracts/smart_contracts/qwoop_buyback/`, `qwoop_buyback_v2/` | the buy-and-burn of $QWOOP, its spend bounds |
| BurnVault | `contracts/smart_contracts/burn_vault/` | tokens that go in never come out |
| Tinyman glue | `contracts/smart_contracts/lib/tinyman.algo.ts` | pool address derivation, the pool reads |
| Curve and Window math | `packages/curve/` | rounding always in the curve's favour; the contracts are tested against it |
| Rewards tree | `packages/market/src/rewards.ts` | leaf and node encoding, the weekly allocation |
| API | `apps/api/` | the transaction builder, the fee sponsor and its caps, sign-in, votes, rate limits |
| Indexer and keeper | `apps/indexer/` | event decoding, the keeper's calls, the weekly cashback post, the keys it holds |
| Web | `apps/web/` | the check of every group before the wallet signs it, including the on-chain check of a Pact pool before a Terminal trade uses it |

Out of scope: Tinyman, Pact, Valar's delegation contracts, Algorand itself, the wallets, and third-party hosting, unless Qwoop uses them in an unsafe way. How Qwoop uses them (the pools the Terminal and the contracts accept, the keys it delegates to Valar) is in scope.

## Roles that hold keys

None of these can take user-deposited funds (curves, LP, locks, orders, burned tokens). QwoopRewards is the one place where a key decides a payout, described in the next section. Today one Falcon-1024 account, the treasury, also holds the rewards guardian and node operator roles and manages the Valar delegation; moving those roles to separate accounts is planned, not done.

| Role | Holder today | Can | Cannot |
|---|---|---|---|
| Deployer | factory, buyback, rewards, BurnVault: `MIDHAOQWHIX4DB3N2CQQAQBZSJ242EZLURQVMGOO2JQAPOZW4GKIA5CSHE`; Locker, Orders: `7VPPPFINTXKARA5QP4NTXJNR2MOZ5Z5HKERQDLOJ4RFU5NJAG2S755JLPI` | create the apps; on QwoopBuyback 1 only, `setFactory` and `setToken` once each. Both were used at launch (factory 3802288143, $QWOOP), so nothing is left | anything else: the factory, rewards, BurnVault, Locker and Orders give their creator no power |
| Treasury | `RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ` (Falcon-1024) | receive 20% of every new ALGO that reaches QwoopBuyback 1 (platform fees, and whatever the cashback sends there), and the 1% QwoopOrders fee; both shares are fixed at create | change either share, touch curves, LP, locks, orders or user balances |
| Node operator (factory) | the treasury | `goOnline` / `goOffline` (register the factory's account for consensus with participation keys), `setNodeOperator` (hand the role on, or end it with the zero address) | move ALGO or tokens: the keyreg fee comes out of its own payment in the same group, never out of what the factory owes |
| Rewards poster | `U4PFZ2CNCNWP2ZGEMPMO35MAUV6SQFMAWEPH3XGTOENK4NAWMWGHOVZT4Y` | `postRoot`, `cancelRoot`, `setPoster`; on v1, send part of the unallocated ALGO to the buyback at once with a post (known issue 2) | make a root claimable before its 48 h; allocate more than the app holds and does not owe. A root it posts can give unclaimed and unallocated cashback to any address, itself included, if nobody cancels it within 48 h |
| Rewards guardian | the treasury | `cancelRoot` (a root still waiting), `retirePoster` (for good: no root can be posted again), `setGuardian` | post roots or send ALGO. Its cancels and `flush` can send cashback to the buyback, which pays 20% of it to the treasury, the same account |
| Keeper | the indexer service, which also holds the poster key: both are hot keys on its server | call the permissionless methods on time (settle, graduate, harvest, poke, sweep, order fills and expiries) and, with the poster key, post the weekly root | anything a stranger could not also do, apart from what the poster key allows |
| Fee sponsor (API) | `HYX7ULEEYW3L47CZOLXD6T3Y5MFDVVELNON7ROTNCSISAFCVFJMAW43AYI` | pay the network fee of groups the API built itself, within daily caps | sign for users; it only signs its own fee transaction |
| API operator | the team | `QWOOP_PAUSE`: an off-chain switch that makes the API stop building transactions (all, or the methods named) and/or stop sponsoring fees, with a banner on the site | pause, change or block any contract: the switch never touches the chain, and anyone can still call the contracts directly |

Nobody can update or delete an app, and none of the six can rekey its own account: every approval program rejects any `OnCompletion` other than a plain call, the clear programs are a constant `return 1`, and no program sets `RekeyTo`, `CloseRemainderTo` or `AssetCloseTo` on an inner transaction. The one `DeleteApplication` in the factory, buyback and rewards programs is the opcode-budget helper: it creates a throwaway app and deletes it in the same inner transaction. `node contracts/deploy/verify-mainnet.mjs` checks the code, the fixed wiring and that no app account is rekeyed.

## The cashback trust model (QwoopRewards)

The cashback pays traders back part of the platform fee they paid on the curves, by Merkle claim. It is funded by the factory's surplus, which anyone can push to QwoopRewards with `sweepSurplus`: in practice the consensus rewards of the factory's ALGO, plus any ALGO someone sends to the factory or straight to the rewards app. It never holds curve ALGO, fees or user deposits, it is not a return on holding anything, and it can be zero. Within it, a key decides the payouts:

- **The poster publishes a Merkle root over (address, cumulative total).** The contract checks the aggregates only: the root's total never goes below the live total, and the new allocation plus `toBuyback` never exceeds the ALGO it holds and does not already owe. It does **not** compare leaves with the previous root, so a new root can lower or remove an address's unclaimed amount and give it to another address, the poster's own included, as long as the total does not go down. ALGO already claimed is never taken back, and claims can never add up to more than the live total.
- **48 hours before a root goes live.** Anyone can rebuild the list from public data and check it against the root and the published `dataHash`; the guardian (or the poster) can cancel it with `cancelRoot`. So the poster key, a hot key on the keeper's server, is trusted, and the guardian must check every root within 48 h.
- **The guardian can stop the cashback.** It can cancel every root and retire the poster; after 30 days with no new live root, `flush` sends what is not owed to the buyback. There, as with every new ALGO the buyback receives, 20% goes to the treasury, which is also the guardian today, and the rest buys $QWOOP to burn. What a live root already allocated stays claimable forever.
- **Version 1 pays `toBuyback` at post time** (known issue 2). Version 2 holds it with its root.

QwoopFactory 1.1 sends its surplus to QwoopRewards 1 (3802288052) and its platform fees to QwoopBuyback 1 (3802287944). Both addresses are fixed at create and no method changes them, so factory 1.1 stays wired to those two v1 apps for as long as it exists. The fixed versions can only serve a new factory.

## Known issues (v1)

Both are fixed in code in this repository, tested on LocalNet, and not deployed: the v2 apps can only be wired to a new factory version. Both apps held only their minimum balance on 18 Dec 2026, but QwoopFactory 1.1 keeps sending platform fees to QwoopBuyback 1, and consensus rewards now start reaching QwoopRewards 1, so the exposure renews with every fee and every reward until a new factory replaces them. Current mitigation: frequent pokes, so little sits in the buyback at any time, and a guardian who checks every cashback root.

### Known issue 1 (buyback v1): a poke can be sandwiched

- **Severity as reported:** critical (candidate). **Affects:** QwoopBuyback 1, app 3802287944.
- **Impact:** a poke's spend cap is read from the pool reserve at poke time. An attacker who buys $QWOOP in a separate group right before a poke raises that cap, the poke buys at the inflated price, and the attacker sells back after it, taking part of the poke's spend. Only the buyback's own budget (the platform's fee share) is exposed; no user balance, curve, LP or lock is.
- **Fixed in:** `contracts/smart_contracts/qwoop_buyback_v2` (a cap anchored to past pokes, a refusal when the spot price is more than 5% from a 10-minute average, no swap in the same group). Not deployed.

### Known issue 2 (cashback v1): the buyback share skips the 48 h challenge

- **Severity as reported:** high. **Affects:** QwoopRewards 1, app 3802288052.
- **Impact:** `postRoot` pays its `toBuyback` amount to QwoopBuyback 1 immediately, so neither the 48 h challenge nor `cancelRoot` can hold it back. A dishonest or stolen poster key can send up to all of the app's unallocated ALGO to the buyback in one call. It can go nowhere else (where 20% of it goes to the treasury, like any new ALGO there), and what roots already allocated is untouched.
- **Fixed in:** `contracts/smart_contracts/qwoop_rewards_v2` (`toBuyback` waits with its root and leaves only when the root goes live). Not deployed.

## Status

Live on Algorand mainnet:

| App | Id | Version | Since |
|---|---|---|---|
| QwoopFactory | 3802288143 | `qwoop-factory/1.1` | 6 Dec 2026 |
| QwoopBuyback | 3802287944 | `qwoop-buyback/1` | 6 Dec 2026 |
| QwoopRewards | 3802288052 | `qwoop-rewards/1` | 6 Dec 2026 |
| BurnVault | 3802287821 | `burn-vault/1` | 6 Dec 2026 |
| QwoopLocker | 3816383772 | `qwoop-locker/2` | 17 Dec 2026 |
| QwoopOrders | 3816385589 | `qwoop-orders/2` | 17 Dec 2026 |

$QWOOP is ASA 3802719869. Since 18 Dec 2026 the factory's account is online in consensus through Valar's delegation contract 3816773459 (Valar's code, not ours). The delegation's manager is an address recorded in Valar's contract, today the treasury; it is separate from the factory's node operator role, and `setNodeOperator` does not change it. The manager pays Valar's fee from its own account and can end the delegation. The participation keys can vote and propose blocks but cannot move funds, and the factory's ALGO never goes to Valar.
