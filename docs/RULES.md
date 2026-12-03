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
- **Rounding always favours the curve.** A solvency check runs after every call: ALGO held ≥ everything owed.

## 3. Fees

- **1% on every buy and sell on the curve**, rounded up.
- **Split:** 60% creator, 30% platform, 10% the token's own liquidity fund. Rounding remainders go to the liquidity fund.
- **Creator fees** can be claimed at any time. Anyone can trigger the claim, but the ALGO only goes to the creator.
- **Platform fees** go to an address fixed when the factory is created (a post-quantum Falcon treasury), and fund buyback and burn of $QWOOP.

## 4. The Qwoop Window (instead of an anti-snipe tax)

**The promise:** everyone who buys in the first ~30 seconds pays the same price. Being first in the block gives no edge.

1. **The window lasts 10 rounds** from the launch round (~28 s at 2.8 s per round).
2. **Inside the window a buy is a deposit:** ALGO enters the contract, nothing is bought yet. Selling is impossible: nobody holds tokens yet.
3. **Per-wallet cap in the window:** the cost of 2% of the supply on the fresh curve (~330 ALGO including the fee). The window price is at least the starting price, so no wallet gets more than 2% of the supply from the window. The creator joins the window with the same cap.
4. **When the window closes,** all deposits execute as one single buy on the curve, with the normal 1% fee. The first trade after the window settles it, or anyone can call the public `settleWindow`.
5. **Everyone gets a pro-rata share:** tokens = tokens bought × deposit / total deposits, rounded down. Same price for all, within one base unit.
6. **If deposits exceed what is left of the curve,** the curve fills up and the excess is refunded pro rata.
7. **Rounding dust** (below one base unit per depositor) stays in the contract, claimable by nobody. ALGO refund dust goes to the liquidity fund.

**What it does not solve:** one person with many wallets can still deposit several times, but pays the same price as everyone else, so speed no longer pays. The safety score shows how much of the supply came from wallets funded by the same source (bundle %).

## 5. The creator

- **The creator's first buy** is a window deposit inside the launch transaction, with the same 2% cap and the same price as everyone.
- **The creator's window tokens are locked until graduation.** They cannot be sold on the curve.
- **The creator has no other power:** cannot change anything, cannot pause trading, cannot touch liquidity.

## 6. Graduation: Tinyman v2

- **When:** the trade that sells the last curve token marks the curve complete. Anyone can then trigger graduation (`graduate_begin`, `graduate_finish`) and earns a small reward for doing it.
- **The Tinyman v2 pool receives:** all the real ALGO, plus as much of the liquidity fund as can be paired without moving the price down, plus tokens at exactly the price where the curve ended. No price jump at graduation.
- **The rest of the curve's tokens** are locked forever in the BurnVault (~8.16% of the supply).
- **The LP tokens** stay in the contract forever, with no way out. Liquidity can never be pulled.

## 7. Forbidden by code

- update and delete on any contract;
- any admin key able to move funds, pause trading or change fees;
- non-empty ASA roles;
- selling on the curve after it completes (the exit is the pool);
- hidden fees: everything the contract collects is emitted as an ARC-28 event.

## 8. What we never promise

No price, no yield, no "100x". A token launched on Qwoop can go to zero. Qwoop guarantees the rules, not the value.

## Status

Work in progress. `packages/curve` (the curve and the Window) and `BurnVault` are tested. `QwoopFactory` (curve phase and the Window) is tested offline on the algorand-typescript emulator, against `packages/curve`, with property tests and a money invariant checked after every call. Integration and attack tests on LocalNet come next; graduation to Tinyman v2 and the $QWOOP buyback are not written yet. Nothing is deployed on mainnet.
