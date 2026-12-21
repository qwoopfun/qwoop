# @qwoop/asa-risk

Reads any Algorand Standard Asset (ASA) from mainnet and returns 14 facts about it: who can freeze it, claw it back or change it, how the supply is spread, the main pool and how much of its LP is locked. Each fact links to its on-chain evidence. The package gives no score and no verdict: the reader weighs the facts.

It is the library behind Qwoop's `/v1/risk/:assetId` API and the `/scan` page. MIT, no runtime dependencies, amounts in `bigint`.

## Install and run

Node 22.12 or later (the REST reader parses JSON integers as `bigint` with `JSON.parse` source text).

```sh
npm install @qwoop/asa-risk
```

```ts
import { createRestReader, scan } from '@qwoop/asa-risk'

const reader = createRestReader({
  algod: 'https://mainnet-api.4160.nodely.dev',
  indexer: 'https://mainnet-idx.4160.nodely.dev',
  maxCalls: 25, // node requests per scan (default 20)
  maxMs: 3000, // from the first request (default 3000)
})

const report = await scan(reader, '31566704') // null when the asset does not exist
for (const f of report?.facts ?? []) console.log(f.code, f.status, f.level, f.degraded)
```

`scan` throws `NonCanonicalAssetId` for an id that is not a plain decimal (`"031566704"`, `"1e5"`). `parseAssetId` checks one without throwing.

## The report

| Field | Meaning |
|---|---|
| `facts` | 14 facts, one per code below |
| `status` | `ok`, `not_applicable` (a rule that cannot apply, e.g. LP lock on a token with no pool) or `unavailable` (the read failed or ran out of budget) |
| `level` | `info`, `notice` or `attention`, only when `status` is `ok` |
| `degraded` | the fact was read only in part (a page limit, the budget); show it with that caveat |
| `evidence` | asset, account, application or transaction ids, and registry entries, that the fact rests on |
| `evaluatedAtRound` | the round the facts were read at |
| `methodologyVersion` | the rules that set each level; changes are in `registry/METHODOLOGY-CHANGELOG.md` |

Fact codes: `clawback`, `freeze`, `defaultFrozen`, `manager`, `roleAccounts`, `supply`, `reserve`, `top10`, `creatorShare`, `liquidity`, `lpLock`, `metadata`, `age`, `nameCollision`.

`assetKind` is `fungible`, `nft_1of1`, `nft_edition` or `lp_token`. For an LP token, `parentPool` names the pool its facts belong to.

## Reading the chain

`ChainReader` is the interface the scan reads through. `createRestReader` implements it over the algod and indexer REST APIs with `fetch` and enforces the call and time budget. A fact the budget cuts short comes out `degraded` or `unavailable`, never guessed.

Optional reader methods let a caller add what only it knows:

- `getPools(assetId)`: pools the caller has indexed. Without it, Tinyman v2 pools against ALGO and USDC and the Tinyman v1.1 pool against ALGO are derived from their addresses.
- `getCustody(assetId)`: who owns what a locker contract holds, so a lock does not hide a holder.

## Registry

`registry/` holds the reference data the facts are checked against: DEX factories and their program hashes, LP lockers (TinyLock, Vestige vaults, Qwoop Locker), burn vaults, known assets for look-alike names, Pact pools. Each file is plain JSON, versioned with the package.

## Known limitations

- An application that holds a role and has never signed a transaction cannot be told from an unused wallet. The role fact still reports the role.
- Ed25519 signatures do not show whether a key is on a hardware wallet.
- Staked LP (farms) is never counted as locked.
- Tinyman v1.0 pools are not derived.

## Tests

```sh
npm test                 # unit tests and recorded mainnet scans, replayed offline
npm run localnet-roles   # role combinations on AlgoKit LocalNet (algod :4001, indexer :8980)
```

## Not advice

The facts are read from the chain at the round shown. They are not financial advice and not a verdict on any project: a right someone holds is not a claim they will use it.

## Issues

https://github.com/qwoopfun/qwoop/issues
