<p align="center">
  <img src="apps/teaser/og.png" alt="qwoop" width="600">
</p>

# qwoop

A fair token launchpad on Algorand. After the creator's optional first buy, every launch opens with a short window where every depositor pays one shared price, then trades on a bonding curve and graduates to a Tinyman v2 pool whose liquidity is locked forever. The contracts are immutable: no update, no delete, no admin key that can move funds.

[qwoop.fun](https://qwoop.fun) · [@qwoopfun](https://x.com/qwoopfun) · qwoop.algo

> Work in progress. Nothing is deployed on mainnet yet.

## How it works

- **The creator's first buy.** Optional, inside the launch call, before the Window, on the fresh curve from the starting price: at most 2% of the supply, locked until graduation.
- **The Qwoop Window.** Everyone who deposits in the Window, the first ~28 seconds after launch, pays the same price, so there is no block-0 race and no sniper edge.
- **The curve.** After the Window, tokens trade on a bonding curve held by the factory. All curve math is integer (`bigint`) and rounds in the curve's favour.
- **Graduation.** When a curve completes, anyone can graduate it: the factory creates a Tinyman v2 pool at exactly the curve's final price and locks the LP tokens forever. If graduation never comes, sells reopen after 30 days.
- **Empty ASA roles.** Every token has no manager, freeze, clawback or extra minting.
- **Fee rebate.** Each week, part of the platform fee traders paid can come back to them, paid only from the consensus rewards of the ALGO held in the curves and published as a Merkle root that goes live after a 48 h challenge.
- **Buy and burn.** 80% of the platform's fee share buys $QWOOP on its own curve and locks it in a vault with no way out.
- **Network fees.** The platform's fee sponsor pays the network fee of most trades, within daily caps.

The full rules, with every number, are in [docs/RULES.md](docs/RULES.md).

## Architecture

```mermaid
flowchart LR
  W[Web app<br/>Next.js] -->|quote, build group| A[API<br/>Fastify]
  W -->|checks the group, signs| Wa[Wallet<br/>Pera, Lute]
  Wa --> A
  A -->|submit| N[(Algorand)]
  N --> I[Indexer + keeper<br/>+ weekly cashback]
  I -->|only writer| P[(Postgres<br/>RLS roles)]
  P -->|read only| A
  subgraph On chain, immutable
    F[QwoopFactory] --> T[Tinyman v2 pool]
    F -->|fees| B[QwoopBuyback] --> V[BurnVault]
    F -->|consensus rewards| R[QwoopRewards]
  end
```

- **Contracts** (Algorand TypeScript, puya-ts): `QwoopFactory` holds every curve and the Window, graduates to Tinyman v2 and harvests only the fees the locked LP earns. `QwoopRewards` pays the weekly fee rebate by Merkle proof. `QwoopBuyback` buys $QWOOP and sends it to `BurnVault`. The deploy compares the code on chain with the compiled TEAL in this repository and records its sha256.
- **Indexer** (`apps/indexer`): decodes the ARC-28 events of every factory version (a fix is a new factory next to the old one, which keeps trading) into Postgres in one transaction with its watermark, runs the keeper (settle, graduate, poke, sweep: all permissionless calls) and posts the weekly cashback root.
- **API** (`apps/api`): read endpoints, a WebSocket feed, and a transaction builder. It builds every group users sign, checks the signed group byte for byte before sending it, and sponsors the network fee only of groups it built.
- **Web** (`apps/web`): before anything reaches the wallet, the browser checks every transaction the user would sign: sender, no rekey, no close-out, only Qwoop's own apps and the Tinyman pool. The contract ids are baked into the build, so a compromised API cannot change them.

## Repository

| Path | What |
|---|---|
| `contracts` | The four contracts, the Tinyman glue, compiled TEAL and ARC-56 specs (`smart_contracts/artifacts`), typed clients (`clients`), the deploy, emulator tests (`tests`) and LocalNet tests (`integration`). |
| `packages/curve` | The curve and Window math, the single source of truth, with property-based tests (fast-check). |
| `packages/market` | ABI and event decoding, candles, holders and safety signals, the rewards Merkle tree. |
| `packages/db` | The Postgres schema, migrations, roles and row-level security. |
| `apps/indexer` | Indexer, keeper and the weekly cashback job. |
| `apps/api` | The HTTP and WebSocket API, the transaction builder and the fee sponsor. |
| `apps/web` | The Qwoop Terminal. |
| `apps/teaser` | The static page at qwoop.fun. |

## Develop

Requires Node 22.12+. The integration tests also need Docker and [AlgoKit](https://github.com/algorandfoundation/algokit-cli).

```
npm ci
npm run typecheck
npm test                    # offline: math, contracts in the emulator, market, web, API units
npm run build -w @qwoop/contracts   # compiles the contracts and regenerates the clients

npm run db:up               # throwaway Postgres 17 on 127.0.0.1:54329
algokit localnet start
npm run test:integration    # contracts on LocalNet with Tinyman's mainnet bytecode, db, indexer, API
```

A full local stack (LocalNet, deployed contracts, indexer, API) for the web app: `npx tsx apps/api/scripts/localnet-stack.ts`.

CI runs the offline tests, the integration tests and a reproducible-build check that the compiled contracts match the committed artifacts.

## Security

Please report vulnerabilities privately, see [SECURITY.md](SECURITY.md). It also lists every role that holds a key and what it can and cannot do.

## Contributing

Issues and pull requests are welcome; [CONTRIBUTING.md](CONTRIBUTING.md) says how, and who approves.

## License

[MIT](LICENSE)
