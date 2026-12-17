# Security

Qwoop's contracts are immutable once deployed: no update, no delete, no admin key that can move funds. A bug cannot be patched in place, only replaced by a new version, so we would much rather hear about it privately and early.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"), or DM [@qwoopfun](https://x.com/qwoopfun) on X.

Tell us what you found, how to reproduce it, and what an attacker could do with it. We reply as fast as we can and credit you publicly if you want.

## Recognition

Every valid private report gets public credit in the published advisory, if you want it. A reward for a report is at the team's discretion, when the treasury allows it; there is no fixed amount and no guaranteed payment. Any reward we pay is announced with its transaction, like every other payment from the treasury.

What we look at most closely:

| Severity | What it means |
|---|---|
| Critical | funds can be stolen or locked for good (curves, LP, buyback, rewards, user balances) |
| High | funds can be locked for a while, a payout can be skewed, or the API can be made to build a harmful transaction |
| Medium and low | everything else with a real impact |

To qualify: report privately first, include a working proof (on LocalNet or testnet, never against mainnet funds), give us time to protect users before anything goes public, and don't take or keep any funds. Duplicates go to the first report. Issues already listed in this repository, problems in Algorand itself or in third-party apps (Tinyman, wallets, Nodely), phishing, and denial of service by volume are out of scope.

## Scope

| Area | Path | What matters most |
|---|---|---|
| QwoopFactory | `contracts/smart_contracts/qwoop_factory/` | the curves, the Window, graduation to Tinyman v2, the locked LP and its harvest, the 30-day exit, solvency of the global ledger |
| QwoopFactory v2 | `contracts/smart_contracts/qwoop_factory_v2/` | the same, plus Window shares that vest (25% at the settlement, the rest over 48 h) |
| QwoopLocker | `contracts/smart_contracts/qwoop_locker/` | time locks for any ASA: nobody withdraws before `unlockAt`, nobody but the owner ever, the box and opt-in balances |
| QwoopRewards | `contracts/smart_contracts/qwoop_rewards/` | weekly Merkle roots, the 48 h challenge, claims by proof, never paying out more than it holds |
| QwoopBuyback | `contracts/smart_contracts/qwoop_buyback/` | the buy-and-burn of $QWOOP, its sandwich bounds |
| BurnVault | `contracts/smart_contracts/burn_vault/` | tokens that go in never come out |
| Tinyman glue | `contracts/smart_contracts/lib/tinyman.algo.ts` | pool address derivation, the pool reads |
| Curve and Window math | `packages/curve/` | rounding always in the curve's favour; the contracts are tested against it |
| Rewards tree | `packages/market/src/rewards.ts` | leaf and node encoding, the weekly allocation |
| API | `apps/api/` | the transaction builder, the fee sponsor and its caps, sign-in, rate limits |
| Indexer and keeper | `apps/indexer/` | event decoding, the keeper's calls, the weekly cashback post |
| Web | `apps/web/` | the check of every group before the wallet signs it |

Out of scope: Tinyman, Algorand itself, the wallets, and third-party hosting, unless Qwoop uses them in an unsafe way.

## Roles that hold keys

None of these can take user funds. They are listed so you can check that claim.

| Role | Can | Cannot |
|---|---|---|
| Deployer | create the apps; point the buyback at the $QWOOP launch once (`setToken`) | anything after that: it has no other power |
| Treasury | receive its fixed share of platform fees; act as rewards guardian and node operator by default | change the share, touch curves, LP or user balances |
| Node operator | register the factory's participation keys (consensus) | move ALGO or tokens |
| Rewards poster | post a weekly cashback root, which goes live only after 48 h; on rewards app 1 (3802288052, live), also send part of the unallocated ALGO to the buyback at once with the post (`toBuyback`, no 48 h wait: GHSA-xpm4) | post a total larger than the rewards app holds; make a root claimable before its 48 h; send ALGO anywhere but the buyback. Rewards v2 holds `toBuyback` with its root, so it waits the same 48 h |
| Rewards guardian | cancel a pending root; retire the poster for good | post roots or move funds |
| Keeper | call the permissionless methods (settle, graduate, poke, sweep) on time | anything a stranger could not also do |
| Fee sponsor (API) | pay the network fee of groups the API built itself, within daily caps | sign for users; it only signs its own fee transaction |

## Status

Live on Algorand mainnet since 6 Dec 2026: factory app 3802288143, buyback app 3802287944, rewards app 3802288052, $QWOOP ASA 3802719869.
