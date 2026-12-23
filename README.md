<p align="center">
  <img src="apps/teaser/og.png" alt="qwoop" width="600">
</p>

<h1 align="center">qwoop</h1>

<p align="center"><b>Launch a token on Algorand where the first 28 seconds have one price for everyone.</b></p>

<p align="center">
A token launchpad and trading terminal, live on mainnet: no sniper edge at launch, liquidity locked forever, and contracts nobody can change. One script checks those contracts against the chain.
</p>

<p align="center">
  <a href="https://github.com/qwoopfun/qwoop/actions/workflows/ci.yml"><img src="https://github.com/qwoopfun/qwoop/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/qwoopfun/qwoop/actions/workflows/verify-mainnet.yml"><img src="https://github.com/qwoopfun/qwoop/actions/workflows/verify-mainnet.yml/badge.svg" alt="mainnet bytecode check"></a>
  <a href="#deployed-on-mainnet"><img src="https://img.shields.io/badge/algorand_mainnet-live_since_6_Dec_2026-2d2df1" alt="live on Algorand mainnet since 6 Dec 2026"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license: MIT"></a>
</p>

<p align="center">
  <a href="https://qwoop.fun">App</a> ·
  <a href="#30-second-quickstart">Quickstart</a> ·
  <a href="https://qwoop.fun/docs/api">API docs</a> ·
  <a href="#verify-the-contracts-yourself">Verify the contracts</a> ·
  <a href="https://t.me/qwoopfun">Telegram</a> ·
  <a href="https://x.com/qwoopfun">X</a>
</p>

## 30-second quickstart

No key, no sign-up, nothing to install:

```sh
# the price of any token on the Terminal (here USDC, asset 31566704), in ALGO
curl https://api.qwoop.fun/v1/market/tokens/31566704

# launches and trades, live from the chain (Server-Sent Events)
curl -N "https://api.qwoop.fun/v1/stream?topics=launch,trade"
```

Do the contracts on mainnet match this code? Ask the chain. You need Node 22.12+ and no `npm install`:

```sh
git clone --depth 1 https://github.com/qwoopfun/qwoop && cd qwoop
node contracts/deploy/verify-mainnet.mjs
```

Who can freeze a token, and who can pull its liquidity? [`asa-risk`](packages/asa-risk) reads it from the chain for any Algorand token. The demo works offline:

```sh
npm install -w @qwoop/asa-risk && npm run build -w @qwoop/asa-risk
node packages/asa-risk/dist/bin.js --demo
```

Building with an AI agent? Point it at the read-only MCP server:

```json
{ "mcpServers": { "qwoop": { "type": "http", "url": "https://api.qwoop.fun/mcp" } } }
```

## How a launch works

```mermaid
flowchart TB
  L["Launch<br/>one transaction, fixed supply"] --> W["The Window, ~28 s<br/>every deposit pays one price"]
  W --> C["Bonding curve<br/>price set by a formula"]
  C -->|"40,000 ALGO raised"| G["Graduation<br/>anyone can trigger it"]
  G --> T["Tinyman v2 pool<br/>liquidity locked forever"]
```

## What changes

| | A launch you have to trust | A launch on Qwoop |
|---|---|---|
| **First buyers** | The fastest bot gets the lowest price | Everyone who deposits in the Window pays the same price |
| **Creator's own buy** | Can be hidden among the first trades | At most 2% of the supply, inside the launch call before the Window; public, and locked until graduation |
| **Liquidity** | Can be withdrawn by whoever holds the LP tokens | Held by a contract with no way out |
| **Token roles** | Someone may still freeze or take back tokens | No manager, reserve, freeze or clawback address |
| **The contracts** | An admin key can change the rules | No update, no delete |
| **Proof** | A promise on a website | A script that compares mainnet with this repository |

A creator can still buy from other wallets, as on any open chain, and any token can go to zero. The contracts remove some risks, not all of them: read [the risks](https://qwoop.fun/risks).

## Why this exists

On most launchpads the first seconds decide who wins, and a bot is always faster than a person. We wanted a launch where speed buys nothing. Algorand makes that practical: blocks are final in about 2.8 seconds, a group of transactions happens whole or not at all, and a token can be created with no owner.

The second reason is trust. "Liquidity locked" and "contracts immutable" are easy to write on a page, so everything that runs the platform is in this repository: the contracts, their compiled TEAL and ARC-56 specs, the deploy scripts and records, the indexer, the API and the web app. No key can take user-deposited funds: the curves, the locked LP, QwoopLocker, QwoopOrders and BurnVault have no admin at all, and the factory's node operator only registers consensus keys, which cannot move funds. The one place where a key decides a payout is the traders' cashback, whose poster and guardian keys are described exactly in [SECURITY.md](SECURITY.md#the-cashback-trust-model-qwooprewards).

## What's live

- **The Qwoop Window.** Every launch opens with a ~28 second window (10 rounds) where every depositor pays one shared price. Deposits settle as a single buy, so there is no block-0 race and no sniper edge. The creator's optional first buy (at most 2% of the supply) happens inside the launch call, before the Window, and stays locked until graduation.
- **The bonding curve.** After the Window, the token trades on a constant-product curve with a virtual reserve, held by `QwoopFactory`. All curve math is integer (`bigint`), rounds in the curve's favour, and is shared between the contract tests and the off-chain quotes (`packages/curve`). A solvency check runs after every call.
- **Graduation to Tinyman v2, LP locked forever.** When a curve completes, anyone can graduate it: the factory computes the pool address itself, seeds a Tinyman v2 pool at exactly the curve's final price and keeps the LP tokens forever, with no way out. `harvest` later removes only the LP that trading fees added. If a completed curve is not graduated within 30 days, sells on that curve reopen.
- **Empty ASA roles.** Every launched token has no manager, reserve, freeze or clawback address, and the whole supply is minted once inside the contract.
- **The Terminal.** Trades Algorand tokens that have a Tinyman v2 pool or a Pact pool, not only Qwoop launches: a token with only a Pact pool trades there, and a trade can be split between both when both are deep enough. The user's wallet signs every swap; Tinyman and Pact are third-party AMMs, not Qwoop contracts.
- **Limit orders (`QwoopOrders`).** Buy or sell orders on any Tinyman v2 (asset, ALGO) pool, held by an immutable app. Anyone can fill an order once the pool price meets it; the app derives the canonical pool itself, refuses any output below the order's minimum and sends the owner everything the swap gives. Sell orders are refused for assets with a freeze or clawback address, or frozen by default. Orders expire after at most 30 days.
- **Locks for any ASA (`QwoopLocker`).** Time locks up to 10 years for any token, LP tokens included. Nobody can withdraw before the unlock time, and nobody but the owner ever. ASAs with a clawback address, or frozen by default, are refused.
- **$QWOOP governance.** Voting power comes from $QWOOP locked in `QwoopLocker`, weighted by time left and lock age. Votes are wallet signatures over a hash of the full proposal and its snapshot, so anyone can recount a result from the chain (`packages/market/src/governance.ts`). Governance is advisory: nothing is enforced on chain.
- **Buy and burn.** `QwoopBuyback` takes the platform fee share, pays the treasury a share fixed forever at deploy (20%), and buys $QWOOP with the rest, which goes to `BurnVault`, an app with no way out.
- **Cashback.** The factory's ALGO is online in Algorand consensus. Its consensus rewards (plus any ALGO someone sends to the factory or the rewards app) fund a weekly cashback: part of the platform fee each trader paid, claimed by Merkle proof once a root has passed a 48 h challenge window. It depends on the network and can be zero; it is never a return on holding anything.
- **Post-quantum (Falcon-1024) accounts, end to end.** Pera's Quantum (Falcon-1024) accounts can launch, trade, place orders, lock, sign in and vote; the browser and API checks account for the Falcon fee surcharge. The treasury itself is a Falcon-1024 account.

Every number (fees, caps, the Window, graduation) is in [docs/RULES.md](docs/RULES.md).

## Integrate with Qwoop

- **Call the contracts.** Every contract has an ARC-56 spec next to its TEAL (`contracts/smart_contracts/artifacts/*/*.arc56.json`) and a typed TypeScript client generated from it (`contracts/clients`, for `@algorandfoundation/algokit-utils`). Read-only methods (`version`, `getCurve`, `balanceOf`, `getLock`, `getOrder`, ...) can be simulated without a signature.
- **Follow the events.** Every contract but BurnVault emits ARC-28 events (launches, deposits, trades, graduations, claims, harvests, locks, orders, cashback roots and claims), declared in each ARC-56 `events` list. The indexer's decoders are in `packages/market`.
- **Read the public API.** `https://api.qwoop.fun/v1` serves launches, trades, candles, holders, locks, orders and supply as JSON, with no key and a rate limit (300 requests a minute). The endpoints are listed at [qwoop.fun/docs/api](https://qwoop.fun/docs/api).

```sh
curl https://api.qwoop.fun/v1/status                    # indexed round, lag, sponsor and pause state
curl https://api.qwoop.fun/v1/launches/0                # $QWOOP's launch: curve, price, holders, pool
curl "https://api.qwoop.fun/v1/launches?limit=5"        # the latest launches
curl https://api.qwoop.fun/v1/supply/3802719869         # total, burned, locked and circulating supply
```

## Architecture

```mermaid
flowchart LR
  subgraph OFF["Off chain"]
    W[Web app<br/>Next.js]
    Wa[User wallet<br/>Pera, Lute, Falcon accounts]
    A[API<br/>Fastify]
    I[Indexer + keeper<br/>+ weekly cashback]
    P[(Postgres<br/>RLS roles)]
  end
  W -->|asks for a group| A
  A -->|unsigned group| W
  W -->|checks every txn, then asks to sign| Wa
  Wa -->|signed group| W
  W -->|signed group| A
  A -->|same bytes it built: submit| N[(Algorand)]
  N --> I
  I -->|writes chain data| P
  A -->|reads chain data, writes sessions, votes, profiles| P
  subgraph QW["Qwoop contracts, immutable"]
    F[QwoopFactory]
    B[QwoopBuyback]
    V[BurnVault]
    R[QwoopRewards]
    O[QwoopOrders]
    L[QwoopLocker]
  end
  subgraph EXT["External AMMs, not Qwoop code"]
    T[Tinyman v2 pools]
    PA[Pact pools]
  end
  F -->|graduation, LP locked forever| T
  F -->|platform fees| B
  B -->|buys $QWOOP| T
  B -->|$QWOOP| V
  F -->|consensus rewards| R
  R -->|toBuyback, flush| B
  B -->|20% of new ALGO| TR[Treasury<br/>Falcon-1024 account]
  O -->|fills| T
  O -->|1% fee on fills| TR
  Wa -.->|Terminal swaps, signed by the user| T
  Wa -.->|Terminal swaps, signed by the user| PA
  L -.->|locked $QWOOP = voting power| A
```

- **Contracts** (`contracts`, Algorand TypeScript compiled by puya-ts): `QwoopFactory` holds every curve and the Window, graduates to Tinyman v2 and harvests only the fees the locked LP accrues. `QwoopBuyback` buys $QWOOP and sends it to `BurnVault`. `QwoopRewards` pays the weekly cashback by Merkle proof. `QwoopLocker` and `QwoopOrders` are standalone apps that work with any ASA. Every contract ships an ARC-56 spec, and every one but BurnVault emits ARC-28 events.
- **Indexer** (`apps/indexer`): decodes the ARC-28 events of every factory version into Postgres, in one transaction with its watermark, and is the only writer of chain data; runs the keeper (settle, graduate, harvest, poke, sweep, order fills and expiries: all permissionless calls) and posts the weekly cashback root.
- **API** (`apps/api`): read endpoints, a WebSocket feed and a transaction builder. It reads chain data and writes only people's data (sign-in sessions, profiles, votes, follows, the fee sponsor's ledger), each through its own database role under row-level security. It builds every group users sign, checks the signed group byte for byte before sending it, and sponsors the network fee only of groups it built.
- **Web** (`apps/web`): before anything reaches the wallet, the browser checks every transaction the user would sign: sender, no rekey, no close-out, only Qwoop's own apps and the expected pools, the amounts the user typed, and a minimum output no lower than the floor the browser computes from the chain. A Pact pool is checked on chain (creator, factory, vault, pair, weights, fee) before a trade may use it. The app ids are baked into the build, so a compromised API cannot swap them.

## Deployed on mainnet

| Component | Id | Version | Deployed |
|---|---|---|---|
| QwoopFactory: launches, Window, curves, graduation | [3802288143](https://lora.algokit.io/mainnet/application/3802288143) | `qwoop-factory/1.1` | 6 Dec 2026 |
| QwoopBuyback: buys $QWOOP with the platform fees | [3802287944](https://lora.algokit.io/mainnet/application/3802287944) | `qwoop-buyback/1` | 6 Dec 2026 |
| QwoopRewards: weekly cashback by Merkle proof | [3802288052](https://lora.algokit.io/mainnet/application/3802288052) | `qwoop-rewards/1` | 6 Dec 2026 |
| BurnVault: holds burned tokens (bought-back $QWOOP, curve leftovers at graduation), no way out | [3802287821](https://lora.algokit.io/mainnet/application/3802287821) | `burn-vault/1` | 6 Dec 2026 |
| QwoopLocker: time locks for any ASA | [3816383772](https://lora.algokit.io/mainnet/application/3816383772) | `qwoop-locker/2` | 17 Dec 2026 |
| QwoopOrders: limit orders on Tinyman v2 pools | [3816385589](https://lora.algokit.io/mainnet/application/3816385589) | `qwoop-orders/2` | 17 Dec 2026 |
| $QWOOP (ASA, created by the factory) | [3802719869](https://lora.algokit.io/mainnet/asset/3802719869) | | 6 Dec 2026 |
| $QWOOP/ALGO Tinyman v2 LP token | [3802723409](https://lora.algokit.io/mainnet/asset/3802723409) | | 6 Dec 2026 |
| Valar delegation (Valar's contract) keeping the factory online | [3816773459](https://lora.algokit.io/mainnet/application/3816773459) | | 18 Dec 2026 |
| Treasury (Falcon-1024 account) | [RIVA7IW4…ZA5TYQ](https://lora.algokit.io/mainnet/account/RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ) | | |

Dates are UTC. The deploy records, with every address, wiring parameter and code hash, are in [`contracts/deploy/deployments`](contracts/deploy/deployments) (`mainnet.json`, `locker-v2-mainnet.json`, `orders-v2-mainnet.json`). A fix never edits a live app: it ships as a new version next to the old one, and the old one keeps working.

**About the version numbers.** No earlier version of any of these apps was ever on mainnet. The factory is 1.1 because 1.0 ran only on testnet: the creator's first buy moved into the launch call before mainnet. QwoopLocker and QwoopOrders are version 2 because an internal security review of version 1 on testnet led to changes before their first mainnet deploy (Locker: ASAs with a clawback or frozen by default are refused; Orders: the opt-in to a new asset is paid by its caller). The next versions of the factory, buyback and rewards (`*_v2` in `contracts/smart_contracts`) are in this repository and not deployed.

## Verify the contracts yourself

You need Node 22.12+.

**1. The committed TEAL is what the source compiles to.** The compiler is pinned (`@algorandfoundation/puya-ts` in `contracts/package.json`). Rebuild and check that nothing changed; CI runs the same check on every push (the `reproducible-build` job):

```sh
npm ci
npm run build -w @qwoop/contracts
git diff --exit-code -- contracts/smart_contracts/artifacts contracts/clients
```

**2. The code on chain is the committed TEAL, and the wiring is the deploy record's.** One dependency-free script reads every app in the mainnet deploy records from a public algod and checks, for each one: the approval and clear programs on chain against the committed TEAL compiled by algod and against the ARC-56 `byteCode`; the approval hash against the record; the global state fixed at create (treasury, share, linked apps, Tinyman, NFD registry) against the record; the creator; and that the app account is not rekeyed. It prints a table and exits with 1 on any mismatch.

```sh
node contracts/deploy/verify-mainnet.mjs
# or: npm run verify:mainnet -w @qwoop/contracts
# your own node: ALGOD_URL=https://... ALGOD_TOKEN=...   compile elsewhere: COMPILE_URL=http://localhost:4001 COMPILE_TOKEN=...
```

It is one short file with no dependency ([`contracts/deploy/verify-mainnet.mjs`](contracts/deploy/verify-mainnet.mjs)): read it before you trust its output. By default it reads a free public node; for full trust, point `ALGOD_URL` at your own node. It also fails when any of the six live apps is missing from the records or checked twice, and when a compile node you named (`COMPILE_URL`) cannot compile. The hashes it should report:

| App id | Artifact | Approval program sha256 | Clear program sha256 |
|---|---|---|---|
| 3802288143 | `qwoop_factory/QwoopFactory` | `5795ebc08e816dbb69230769180e96201986de9719fd2b76c6702527d86f7224` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |
| 3802287944 | `qwoop_buyback/QwoopBuyback` | `501a64dbd3ff9d6738bedfa46c7525fc55f97dadd82f5c623202c8293a5dad3f` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |
| 3802288052 | `qwoop_rewards/QwoopRewards` | `7ac507f123aeb3237dc4c53b6478899b9886c8b091db2a20c575dab6d811d94e` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |
| 3802287821 | `burn_vault/BurnVault` | `5ec9fb1b7706e9bb510a59e527d4462dcc2812b0aacf0665980e76c1fab54007` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |
| 3816383772 | `qwoop_locker/QwoopLocker` | `06010d4800bac59aae653797c382056bfa933a811327dba88c7d331d230f9bca` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |
| 3816385589 | `qwoop_orders/QwoopOrders` | `0819aadac19ef509a241bb0aa08e8222b138bf3d3682785e9999bde53710d0d4` | `ed90f0d2da1f1d1abd773c45230651a292a90edbc12a7bf859a493a12a640ce7` |

Every clear program is the same four bytes (`#pragma version 11`, `pushint 1`, `return`). The approval hashes are also in the deploy records (`code`), and the deploy scripts ran the same comparison before writing a record (`verifyAppCode` in `contracts/deploy/deploy.ts`). The `commit` field of a record points to the working repository this public one is exported from, so compare bytecode, not commit ids.

**3. What the keys can and cannot do.** Every contract is created without update or delete: each approval program rejects any call that is not a plain `NoOp`, which you can read in the TEAL and the ARC-56 specs. [SECURITY.md](SECURITY.md#roles-that-hold-keys) lists every role that holds a key (deployer, treasury, node operator, rewards poster and guardian, keeper, fee sponsor, the API's off-chain pause), its holder today and what it can and cannot do.

## Repository

| Path | What |
|---|---|
| `contracts/smart_contracts` | The contracts: factory, buyback, rewards, burn vault, locker, orders, the next versions not deployed yet (`*_v2`) and the Tinyman v2 glue (`lib`). |
| `contracts/smart_contracts/artifacts` | Compiled TEAL, source maps and ARC-56 specs, committed and checked by CI. |
| `contracts/clients` | Typed clients generated from the ARC-56 specs. |
| `contracts/tests`, `contracts/integration` | Emulator tests, and LocalNet tests with Tinyman v2's mainnet bytecode, including attack simulations. |
| `contracts/deploy` | Deploy scripts, the deploy records (`deployments/*.json`) and `verify-mainnet.mjs`. |
| `contracts/prototypes/arc89` | An ARC-89 (ASA metadata registry) prototype. |
| `packages/curve` | The curve and Window math, the single source of truth, with property-based tests (fast-check). |
| `packages/market` | ABI and event decoding, routing (Tinyman and Pact), candles, holders, safety signals, the cashback Merkle tree, governance counting. |
| `packages/asa-risk` | Who controls any Algorand token and how its liquidity is held: 14 facts with their on-chain evidence, as a command and a library. |
| `packages/db` | The Postgres schema, migrations, roles and row-level security. |
| `apps/indexer` | Indexer, keeper and the weekly cashback job. |
| `apps/api` | HTTP and WebSocket API, transaction builder, fee sponsor. |
| `apps/web` | The Qwoop Terminal and launchpad (Next.js), served at qwoop.fun. |
| `apps/teaser` | The static countdown page qwoop.fun showed before the 6 Dec 2026 launch, kept for its assets. |

## Run the tests

Requires Node 22.12+. The integration tests also need Docker and AlgoKit.

```sh
npm ci
npm run typecheck
npm test                             # offline: curve math (property tests), contracts in the emulator, market, web, API units
npm run build -w @qwoop/contracts    # compiles the contracts and regenerates the clients

npm run db:up                        # throwaway Postgres 17 on 127.0.0.1:54329
algokit localnet start
npm run test:integration             # contracts on LocalNet with Tinyman's mainnet bytecode, db, indexer, API
```

A full local stack (LocalNet, deployed contracts, indexer, API) for the web app: `npx tsx apps/api/scripts/localnet-stack.ts`.

CI runs the offline tests, the integration tests, the reproducible-build check, CodeQL and a weekly dependency check.

## Security

- **Immutable contracts.** No update, no delete, and no key over user-deposited funds. A bug cannot be patched in place, only replaced by a new version, which is why a private report early matters so much.
- **Report privately.** See [SECURITY.md](SECURITY.md): how to report, what is in scope, every key-holding role and its limits, and the cashback's trust model.
- **Two known issues in v1, both fixed in code not yet deployed** ([SECURITY.md, known issues](SECURITY.md#known-issues-v1)). QwoopBuyback 1 can be sandwiched around a poke, and QwoopRewards 1 pays its buyback share when a root is posted rather than when it goes live. Neither touches user balances. Both apps held only their minimum balance on 18 Dec 2026, but factory 1.1 keeps feeding them, so the exposure renews until a new factory replaces them; frequent pokes and a guardian who checks every cashback root keep it small meanwhile.
- **Checked on both sides.** The browser checks every transaction before the wallet sees it, and the API checks every signed group byte for byte against what it built before it submits it.
- **No external audit.** The contracts are covered by property-based tests on the curve math, emulator tests and attack simulations on LocalNet, all in this repository and run by CI.

## Standards

| ARC | Where |
|---|---|
| [ARC-4](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0004.md) | ABI for every method of every contract |
| [ARC-28](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0028.md) | Events for launches, trades, graduations, orders and locks, decoded by the indexer |
| [ARC-56](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0056.md) | App specs, committed next to the TEAL, used to generate the typed clients |
| [ARC-62](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0062.md) | Circulating supply getter, in the next factory version (`qwoop_factory_v2`, not on mainnet yet) |
| [ARC-89](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0089.md) | ASA metadata registry, in the next factory version and a prototype (`contracts/prototypes/arc89`); in progress |

Qwoop is listed as an adopter of ARC-4, ARC-28 and ARC-56 in the ARCs repository ([algorandfoundation/ARCs#521](https://github.com/algorandfoundation/ARCs/pull/521), merged). The ARC-89 adoption entry is open as [algorandfoundation/ARCs#522](https://github.com/algorandfoundation/ARCs/pull/522).

## Roadmap

No dates and no price promises: this is the order we work in.

- **Now:** prices for every token with an ALGO pool, quiet ones included, as Vestige closes on 31 December 2026.
- **Next:** Telegram alerts for wallets, creators and launches; creator track records.
- **Later:** the next factory version (`qwoop_factory_v2`, already in this repository, not deployed), with on-chain token metadata (ARC-89) and a circulating supply getter (ARC-62).

What $QWOOP holders decide is on [qwoop.fun/vote](https://qwoop.fun/vote). Want something else? [Open an issue](https://github.com/qwoopfun/qwoop/issues).

## Contributing

New here? Start with a [good first issue](https://github.com/qwoopfun/qwoop/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22): each one names the files, what done looks like and how to test it. Pull requests are welcome; [CONTRIBUTING.md](CONTRIBUTING.md) says how, and who approves.

Prefer something smaller to build on? [algorand-bot-starter](https://github.com/qwoopfun/algorand-bot-starter) turns the event stream into a Telegram or Discord bot.

## License

[MIT](LICENSE)

---

<sub>If this code is useful to you, a ⭐ helps other Algorand developers find it. New releases and tools: follow [@qwoopfun](https://github.com/qwoopfun).</sub>
