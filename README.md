<p align="center">
  <img src="apps/teaser/og.png" alt="qwoop" width="600">
</p>

# qwoop

**The launchpad Algorand deserves.** Fair launches, immutable contracts, liquidity locked forever. No gas, ever.

[qwoop.fun](https://qwoop.fun) · [@qwoopfun](https://x.com/qwoopfun) · qwoop.algo

> Work in progress. Nothing is deployed on mainnet. Testnet is coming first.

## What makes it different

- **The Qwoop Window.** Everyone who buys in the first ~30 seconds pays the same price. No sniper edge, no block-0 race.
- **Immutable by construction.** No update, no delete, no admin key that can move funds or pause trading.
- **Empty ASA roles.** No freeze, no clawback, no extra minting, ever.
- **Liquidity locked forever** in a Tinyman v2 pool at graduation, at exactly the curve's final price.
- **No gas for traders.** Network fees are covered through Algorand fee pooling.
- **Post-quantum treasury.** Platform funds sit on a Falcon (Pera Quantum) account.

The full rules are in [docs/RULES.md](docs/RULES.md).

## Repository

| Path | What |
|---|---|
| `packages/curve` | The curve math and the Qwoop Window in TypeScript `bigint`. The single source of truth, with property-based tests (fast-check). |
| `packages/market` | The data layer of the Qwoop Terminal: decodes the factory's ARC-28 events, builds candles, follows holders and computes the safety signals (bundles, top 10, creator share). |
| `contracts` | Smart contracts in Algorand TypeScript (puya-ts): `BurnVault` and `QwoopFactory` (curve phase and the Window, tested offline; graduation in progress). Compiled TEAL and ARC-56 specs are in `contracts/smart_contracts/artifacts`. |
| `apps/teaser` | The static page at qwoop.fun. No scripts. |

## Develop

Requires Node 22.12+.

```
npm ci
npm test
npm run typecheck
npm run build     # compiles the contracts with puya-ts
```

## Security

Found a bug? Please report it privately, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
