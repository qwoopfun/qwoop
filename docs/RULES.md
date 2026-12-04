# Qwoop rules (v1)

These are the rules the factory contract, `packages/curve`, the API and the site follow. Contracts are published immutable: changing a rule means deploying a new factory version, never editing the old one.

## 1. The token

| What | Value |
|---|---|
| Supply | 1,000,000,000 tokens, 6 decimals (10^15 base units), all created inside the contract at launch |
| ASA roles | manager, reserve, freeze and clawback are empty (zero address): nobody can freeze, claw back or mint |
| Name, ticker, URL, image | chosen by the creator; ARC-3 or ARC-69, metadata hash fixed at creation |
| Launch fee | 10 ALGO plus the minimum balances (curve box and ASA), paid in one transaction |

## 2. The curve

- **Formula:** constant product with a virtual reserve: x · y ≥ k0, where x = 16,000 virtual ALGO + real ALGO and y = tokens left in the curve.
- **Starting market cap:** 16,000 ALGO (fully diluted).
- **Target:** the curve completes at 40,000 real ALGO, after selling 71.43% of the supply.
- **In-app balances:** until graduation, tokens stay in the contract and each holder has an internal balance (a ~0.022 ALGO box, paid by the holder and returned when they sell everything). The ASA is claimed to the wallet after graduation.
- **Rounding always favours the curve.** A solvency check runs after every call. When money comes in (launch, deposit, buy): ALGO held ≥ everything owed, above the minimum balance. When money goes out (sells, claims, graduation, harvest, fees): the call may not leave the app shorter than it found it. A shortfall from outside (say, a network change to minimum balances) stops new money but never locks anyone's way out.

## 3. Fees

- **1% on every buy and sell on the curve**, rounded up.
- **Split:** 60% creator, 30% platform, 10% the token's own liquidity fund. Rounding remainders go to the liquidity fund.
- **Creator fees** can be claimed at any time. Anyone can trigger the claim, but the ALGO only goes to the creator.
- **Platform fees** go to `QwoopBuyback`, an immutable app fixed when the factory is created. Anyone can call its `poke`: it pulls the platform fees, pays the treasury (a post-quantum Falcon account, for the team and running costs) a share fixed forever at deploy, 20%, and spends the other 80% on $QWOOP. The 10 ALGO launch fee is split the same way. While $QWOOP is on its curve, it buys there, after the Window like everyone else. Once $QWOOP has graduated, it buys on the Tinyman pool. Every $QWOOP it holds goes to the BurnVault, which has no way out. One poke every ~14 minutes (300 rounds), each spending on the curve at most 1/200 of its ALGO reserve, virtual plus real (80 ALGO on a fresh curve, 280 ALGO when it is about to complete), or on the pool reserve × pool fee / 2 (0.15% at Tinyman's 0.3%, the fee read from the pool at every poke), so a sandwich costs the attacker more in fees than it earns. Like `harvest`, a poke must be called directly, with no other app call in its group (4 Dec).

## 4. The Qwoop Window (instead of an anti-snipe tax)

**The promise:** everyone who buys in the first ~30 seconds pays the same price. Being first in the block gives no edge.

1. **The window lasts 10 rounds** from the launch round (~28 s at 2.8 s per round).
2. **Inside the window a buy is a deposit:** ALGO enters the contract, nothing is bought yet. Selling is impossible: nobody holds tokens yet.
3. **Per-wallet cap in the window:** the cost of 2% of the supply on the fresh curve (~330 ALGO including the fee). The window price is at least the starting price, so no wallet gets more than 2% of the supply from the window. The creator joins the window with the same cap.
4. **When the window closes,** all deposits execute as one single buy on the curve, with the normal 1% fee. The first trade after the window settles it, or anyone can call the public `settleWindow`.
5. **Everyone gets a pro-rata share:** tokens = tokens bought × deposit / total deposits, rounded down. Same price for all, within one base unit.
6. **If deposits exceed what is left of the curve,** the curve fills up and the excess is refunded pro rata.
7. **Rounding dust** (below one base unit per depositor) stays in the contract, claimable by nobody. ALGO refund dust goes to the liquidity fund, or to the platform fees if the last window share is claimed after graduation.

**What it does not solve:** one person with many wallets can still deposit several times, but pays the same price as everyone else, so speed no longer pays. The safety score shows how much of the supply came from wallets funded by the same source (bundle %).

## 5. The creator

- **The creator's first buy** is a window deposit inside the launch transaction, with the same 2% cap and the same price as everyone.
- **The creator's window tokens are locked until graduation** and unlock in full at graduation, no vesting (as the contract says). They cannot be sold on the curve, with one exception: the exit after 30 days (§6).
- **The creator has no other power:** cannot change anything, cannot pause trading, cannot touch liquidity.

## 6. Graduation: Tinyman v2

- **When:** the trade that sells the last curve token marks the curve complete. Anyone can then graduate the token in one group: bootstrap its Tinyman v2 pool (unless someone already did) and call `graduate`. The caller pays the pool bootstrap (~0.95 ALGO) and the opt-ins (0.1–0.2 ALGO) and gets a 2 ALGO reward from the token's liquidity fund.
- **The pool address is computed by the contract** from Tinyman's pool template, exactly as Tinyman checks it. It is never taken from the caller.
- **Holders get the ASA only after graduation:** they opt in to the token and call `claimTokens`. The creator's Window tokens unlock at the same moment. Window rounding dust (below one base unit per depositor) stays in the contract, claimable by nobody.
- **Liquidity fund above what can be paired** (only above 16,000 ALGO in the fund, in practice never) goes to the platform, for the buyback.
- **The Tinyman v2 pool receives:** all the real ALGO, plus as much of the liquidity fund as can be paired without moving the price down, plus tokens at exactly the price where the curve ended. No price jump at graduation.
- **The rest of the curve's tokens** are locked forever in the BurnVault (~8.16% of the supply).
- **The LP tokens** stay in the contract forever, with no way out. Liquidity can never be pulled.
- **Fees after graduation (`harvest`):** Tinyman pays 0.25% of every swap to the pool's liquidity, almost all of it ours. Anyone can call `harvest`. It removes only the LP that the fees added: the value of one LP (sqrt(reserves product) / LP issued) only grows with fees, and the contract keeps enough LP that the locked value never drops below what graduation locked. Of that growth, 10% stays in the pool for good. The rest comes out as ALGO and tokens: the ALGO goes half to the creator and half to the platform fees (so 20% treasury, 80% $QWOOP buyback); the tokens go to the BurnVault. The call must reference ALGO (asset 0) itself, otherwise Tinyman pays out the token only (`contracts/deploy/deploy.ts`, `harvest`). A harvest must be called directly (not from another app) and alone in its group, with no call to any other app, so nobody can wrap it between a swap and the swap back to change its ALGO/token mix (4 Dec).
- **The exit if graduation never comes (4 Dec):** if a curve completes and does not graduate within 30 days (e.g. Tinyman retires its validator), sells on the curve open again, at the curve price with the same 1% fee. The creator may sell the locked window tokens too. Buys stay closed, and graduation stays possible at any time with what is left. The 30 days run on block time, not rounds. The liquidity fund stays for a later graduation.

## 6b. On-chain identity (no funds, no state)

- **`linkToNfd`:** anyone may call it, only towards `qwoop.algo` or one of its segments, and it only completes what the NFD's owner started (the factory's address in the NFD's pending addresses). Wallets and explorers then show every Qwoop token as created by qwoop.algo. Same call as Reti's pools.
- **`attest`:** the launch's creator only. The factory pays itself 0 ALGO with the note `qwoop:attest:<launch id>:<text>`, the proof asset lists (Tinyman's asa-list, Pera) ask of the ASA's creator account, which is the factory. It moves no funds and changes nothing.

## 6c. The factory online for consensus (4 Dec)

- **`goOnline` / `goOffline`:** the node operator only. They register the factory's account online with the participation keys of the operator's node, or take it offline, so the ALGO waiting in the curves helps run Algorand. Participation keys vote and propose blocks; they cannot move funds. The keyreg fee comes out of the operator's own payment in the same group (2 ALGO makes the account eligible for block rewards), never out of what the factory owes. Never non-participating, which could not be undone.
- **`setNodeOperator`:** the node operator only. Hands the role to another account, or ends it with the zero address. The operator is set at deploy (default: the treasury). No method lets the operator move funds or change any rule.
- **`sweepSurplus`:** anyone. Whatever the factory holds above its minimum balance and everything it owes (block rewards, ALGO sent to it by mistake) is paid to QwoopRewards, the traders' cashback (§6d), a fixed address set at deploy. Without one it is booked as platform fees for the buyback. What the factory owes never moves.
- **What it earns:** block rewards go only to accounts with at least 30,000 ALGO online. How much they pay depends on the network (its fee sink and how much ALGO is online) and on how much ALGO sits in the curves, so it changes all the time and can be zero. Nothing is promised.

## 6d. The traders' cashback: QwoopRewards (4 Dec)

Paid only out of what the factory's ALGO earned online. Nothing else funds it, and it can reach no curve, fee or treasury.

- **Who gets what:** every week, the block rewards that arrived are split over the platform fees each trader paid on the curves, pro rata, each capped at 50% of their fee (0.15% of their volume). What is over the cap goes to the buyback. A self-trade costs at least 0.4% of its volume and earns back at most 0.15%, so wash trading always loses.
- **`postRoot`:** the poster only (the keeper's account). It publishes a Merkle root over (address, total earned so far), the cumulative total it allocates, the hash of the published list, and what goes to the buyback. A root can never allocate more than the app holds and does not already owe, and the total never goes down. One root waits at a time.
- **48 hours before a root goes live.** In that time anyone can rebuild the list from public data, and the guardian (the treasury) or the poster can cancel it with `cancelRoot`. The guardian can only cancel a waiting root and retire the poster (`retirePoster`). It never posts and never moves funds.
- **`claim`:** anyone, for any address. It pays the address in the leaf its total minus what it already claimed. The first claim keeps one box per address, and the box's minimum balance (0.0189 ALGO) comes out of that first payout. The fee sponsor pays a claim's network fee from 0.25 ALGO up.
- **`flush`:** anyone, after 30 days with no new live root. Sends what nobody is owed to the buyback, so nothing is stranded if the poster stops.
- **`setPoster` / `setGuardian`:** each role hands itself on, never the other one.
- **`retirePoster`:** the guardian only. Removes the poster for good, for a lost or stolen poster key: no root can be posted again, what traders are owed stays claimable, and `flush` sends the rest to the buyback after 30 days. There is no way back.
- **Claims never exceed the live root.** What has been claimed can never go above the live root's total, even while the next root waits.
- **No update, no delete, no admin.** What traders are owed stays claimable forever.
- **We never promise an amount.** It depends on the network's rewards and on how much ALGO sits in the curves, and it can be 0. We call it a fee rebate, never yield.

## 7. Forbidden by code

- update and delete on any contract;
- any admin key able to move funds, pause trading or change fees;
- non-empty ASA roles;
- selling on the curve after it completes (the exit is the pool), except the 30-day exit of §6 when graduation never comes;
- hidden fees: everything the contract collects is emitted as an ARC-28 event.

The roles that do hold keys (deployer, treasury, node operator, rewards poster and guardian, keeper, fee sponsor), and what each can and cannot do, are listed in `SECURITY.md`. None of them can move what users are owed.

## 8. What we never promise

No price, no yield, no "100x". A token launched on Qwoop can go to zero. Qwoop guarantees the rules, not the value.

## Status

Work in progress. `packages/curve` (the curve and the Window) and `BurnVault` are tested. `QwoopFactory` (curve phase, the Window and graduation to Tinyman v2) is tested offline on the algorand-typescript emulator, against `packages/curve`, with property tests and a money invariant checked after every call, and on AlgoKit LocalNet against Tinyman v2 deployed from the mainnet bytecode: the full lifecycle, attacks (a pool chosen by the caller, double graduation, griefing the BurnVault), immutability and solvency. Tokens are addressed by their launch id (0, 1, 2, ...), because a new ASA's id is only known once its transaction is in a block. The $QWOOP buyback (`QwoopBuyback`) is tested on LocalNet with the same deploy code as mainnet: setup guards, the curve buy, graduation, the Tinyman buy, the burn. The post-graduation `harvest` is tested on LocalNet against the real Tinyman pool: it takes only the fee growth, the locked value never drops, the ALGO split and the burn add up. Nothing is deployed on mainnet.
