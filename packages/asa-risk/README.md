# asa-risk

**Who can freeze this token? Who can pull its liquidity?** Give `asa-risk` the id of any Algorand token and it answers from the chain: 14 facts, each with the account, application or transaction that proves it. No score and no verdict. No key, no account, no runtime dependencies.

```text
$ asa-risk --demo

USDC  Token, asset 31566704
Recorded from mainnet at round 68070076, 2026-12-20 20:41 UTC

  ATTENTION  Freeze                        3ERES6…O5GE can freeze any holder's tokens.
  ATTENTION  Manager                       37XL3M…HAL4 can change the reserve, freeze addresses and
                                           the manager, and destroy the asset when the creator holds
                                           all of it.
  ATTENTION  Top 10 holders                The 10 biggest holders own 93.28% of what circulates.
  NOTICE     Reserve                       2UEQTE…QFHM is the reserve and holds 99.99%; the manager
                                           can point the reserve elsewhere.
  ...
```

`ATTENTION` marks a right or a concentration to know about, not a bad token: a regulated stablecoin keeps a freeze address on purpose.

## Try it

Node 22.12 or later. The package is not on npm yet, so from the repository:

```sh
git clone --depth 1 https://github.com/qwoopfun/qwoop && cd qwoop
npm install -w @qwoop/asa-risk
npm run build -w @qwoop/asa-risk
node packages/asa-risk/dist/bin.js --demo      # two recorded reports, works offline
node packages/asa-risk/dist/bin.js 31566704    # any asset, read live
```

A live report takes up to 25 requests to [Nodely](https://nodely.io)'s public node, which has a daily limit per address. Pass your own with `--algod` and `--indexer`.

## Stop a bot from buying blind

The exit code is made for scripts. `3` means "could not tell", so a node that is down is never taken for a pass.

```sh
asa-risk 31566704 --only clawback,freeze --fail-on attention && ./buy.sh
```

| Exit code | Meaning |
|---|---|
| `0` | read, and nothing crossed `--fail-on` |
| `1` | a fact crossed `--fail-on` |
| `2` | wrong arguments |
| `3` | the asset or a fact could not be read in full |

`--json` prints one report per line. `--help` lists every option and fact code.

## As a library

```ts
import { createRestReader, factLine, scan } from '@qwoop/asa-risk'

const reader = createRestReader({
  algod: 'https://mainnet-api.4160.nodely.dev',
  indexer: 'https://mainnet-idx.4160.nodely.dev',
  maxCalls: 25, // node requests per scan (default 25)
  maxMs: 10_000, // from the first request (default 3000)
})

const report = await scan(reader, '31566704') // null when the asset does not exist
for (const f of report?.facts ?? []) console.log(f.code, f.level, factLine(f, 6))
```

`scan` throws `NonCanonicalAssetId` for an id that is not a plain decimal (`"031566704"`, `"1e5"`). `parseAssetId` returns null for one instead. The sentences alone, with no Node APIs, are at `@qwoop/asa-risk/text`.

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
- LP in the Qwoop Locker is reported as held by a contract, without its end date, unless the reader has `getLocks`.

## Tests

```sh
npm test                 # unit tests and recorded mainnet scans, replayed offline
npm run localnet-roles   # role combinations on AlgoKit LocalNet (algod :4001, indexer :8980)
```

## Who maintains it

[Qwoop](https://qwoop.fun), a token launchpad and trading terminal on Algorand. That is an interest worth knowing: Qwoop's own contracts are in the registry, under the same rules as anyone's, and each entry names its program hashes and source so you can check it. A wrong fact, or a locker or launchpad that should be in the registry: [open an issue](https://github.com/qwoopfun/qwoop/issues).

## Not advice

The facts are read from the chain at the round shown. They are not financial advice and not a verdict on any project: a right someone holds is not a claim they will use it.
