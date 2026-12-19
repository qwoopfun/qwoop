# ARC-89 + ARC-62 launch factory prototype

An immutable application (no update and no delete; its only privileged method is a creator-only test hook, `clearAllRoles`, kept to reproduce finding 2) that creates an ASA, writes its [ARC-89](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0089.md) metadata in the ASA Metadata Registry with the [ARC-62](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0062.md) circulating supply flag, makes that metadata immutable and then clears the ASA manager. It is the test bed Qwoop used to check whether its next launch factory can adopt ARC-89 and ARC-62 without any privileged account.

**Status:** TestNet and LocalNet prototype only, unaudited, and **not safe to reuse as is**. Nothing here is deployed on MainNet: the ARC-89 registry has no MainNet deployment yet (`TBD` in the spec), and adoption in Qwoop's production factory is planned for its next version. In particular: flow A guesses the ASA id and breaks under MainNet traffic; flow B here takes the registry as a call argument instead of pinning it, does not reject a zero `am` and has no timeout if nobody publishes; the ARC-62 getter does not subtract burned or locked supply. See [Limits](#limits-and-open-questions). `Arc89LaunchSafe` (below) closes the flow B gaps on LocalNet; it is still a reference pattern, not a production factory.

Discussion: [ARCs#356](https://github.com/algorandfoundation/ARCs/pull/356) (ARC-89 thread). Adoption entry: [ARCs#522](https://github.com/algorandfoundation/ARCs/pull/522) (open, `in_progress`).

## Files

| File | What it is |
|---|---|
| `contract.algo.ts` | The `Arc89LaunchProto` contract (puya-ts). |
| `run.ts` | Deploys the factory and runs the flows on LocalNet or TestNet, then reads everything back. |
| `negative.ts` | LocalNet checks that the factory refuses underpaid and unauthorised calls. |
| `artifacts/` | Compiled TEAL, source maps and the ARC-56 app spec (`Arc89LaunchProto.arc56.json`). |
| `client/Arc89LaunchProtoClient.ts` | Typed client generated from the ARC-56 spec. |
| `results/testnet.json`, `results/localnet.json` | Raw output of the runs of 18 Dec 2026. |
| `safe.algo.ts` | `Arc89LaunchSafe`: flow B with the registry pinned, exact payments and a publish window (LocalNet only). |
| `safe.ts` | LocalNet checks for `Arc89LaunchSafe` (22 checks); output in `results/safe-localnet.json`. |
| `artifacts/Arc89LaunchSafe.*`, `client/Arc89LaunchSafeClient.ts` | Its TEAL, ARC-56 spec and typed client. |

## Running it

Requirements: Node.js 20.6 or later (`--env-file`), npm, and for local runs a running [AlgoKit LocalNet](https://github.com/algorandfoundation/algokit-cli) (`algokit localnet start`).

```sh
npm ci                      # exact versions from package-lock.json
npm run localnet            # = tsx run.ts localnet
npx tsx negative.ts         # LocalNet only
```

On LocalNet, `run.ts` creates a random account, funds it with 50 ALGO from the LocalNet dispenser, deploys the registry from the ARC-56 app spec bundled in `@algorandfoundation/asa-metadata-registry-sdk`, then deploys the factory.

TestNet:

```sh
node --env-file=<your env file> --import tsx run.ts testnet
```

- The script reads the deployer mnemonic from the environment variable `DEPLOYER_MNEMONIC` and nothing else. It never prints the mnemonic, only addresses, app ids and transaction ids. `npm run testnet` works too if `DEPLOYER_MNEMONIC` is already set in the environment.
- It talks to the public algod at `https://testnet-api.4160.nodely.dev` and uses the registry singleton `778764613` (`TESTNET_ASA_METADATA_REGISTRY_APP_ID` from the SDK).
- It checks the node's genesis id (`testnet-v1.0` or `dockernet-v1`) and stops on any other network.
- A full TestNet run (A-1, A-2, A-3, B-4) needs roughly 1.15 TestNet ALGO above the deployer's minimum balance, estimated from the costs below (0.1 ALGO to fund the factory, about 0.236 ALGO per token, and the 0.1 ALGO of minimum balance that creating the app adds to the deployer).
- Optional flags: `--factory=<app id>` reuses an existing prototype factory and appends to the existing results file; `--publish=<asset id>:<tag>` runs only step 2 of flow B for a token created earlier.
- Without `--factory`, a run overwrites `results/<network>.json`.

`npm run build` recompiles `contract.algo.ts` with puya-ts and regenerates `artifacts/` and `client/`. Both are committed, so a build is not needed to run the scripts.

Pinned versions: `@algorandfoundation/asa-metadata-registry-sdk` 1.0.0-beta.13, `@algorandfoundation/algokit-utils` 9.2.3, `@algorandfoundation/puya-ts` and `@algorandfoundation/algorand-typescript` 1.3.1, `algosdk` 3.9.0. Pin the SDK version: on 19 Dec 2026 the `latest` dist-tag of the SDK on npm still resolves to the `0.0.1-beta.0` placeholder (the working SDK is under the `main` tag).

## The contract

Every ASA the factory creates has a total of 10^15 base units (6 decimals), manager and reserve set to the factory's app address, and no freeze and no clawback address. The caller passes `name`, `unitName`, `url` and `am`, which the contract does not validate; on TestNet, `run.ts` sets the URL to `algorand://net:testnet/app/778764613?box=#arc89` (the registry's partial URI plus `#arc89`, an ARC-89 native ASA). The metadata is written with:

- Reversible Flags `0x02`: bit 1 (counting from 0), ARC-62 circulating supply;
- Irreversible Flags `0x82`: bit 1, ARC-89 native ASA, and bit 7 (the MSB), immutable (or `0x02` at creation and `arc89_set_immutable` afterwards, in the `separateLock` variant).

| Method | What it does |
|---|---|
| `launch(pay, registry, name, unitName, url, am, metadata, mbr, separateLock)` | Flow A, one app call: creates the ASA, pays the registry box MBR, calls `arc89_create_metadata`, optionally `arc89_set_immutable`, then clears the manager. `pay` must come from the caller and cover 0.1 ALGO (the ASA) plus `mbr`. |
| `create(pay, name, unitName, url, am)` | Flow B, step 1: creates the ASA with `am` set to the ARC-89 hash of the metadata that will be published. `pay` must cover 0.1 ALGO. |
| `publish(pay, registry, asset, metadata)` | Flow B, step 2, open to anyone: writes the metadata (immutable at creation) and clears the manager. Only for ASAs this factory created and still manages. |
| `clearAllRoles(asset)` | Test hook for the trap described in finding 2. Creator-only. |
| `pad()` | Empty call that carries extra box references (flow A with candidate ids). |
| `arc62_get_circulating_supply(asset_id)` | ARC-62 getter (read-only): `total` minus the factory's balance of the ASA. |

"Clears the manager" is one `AssetConfig` that sets manager, freeze and clawback to the zero address and keeps the reserve on the factory (see finding 2).

Bare creation and every ABI method accept only `NoOp` (`bareActions: {"create": ["NoOp"], "call": []}`, and no method allows `UpdateApplication` or `DeleteApplication` in the ARC-56 spec), so the app cannot be updated or deleted.

**Versions.** The source in this folder includes two fixes added after the TestNet deployment: `launch` and `create` check that the payment covers what the factory spends, and `clearAllRoles` is creator-only. The TestNet factory `781672686` runs the original version, without them: its approval program is byte-identical to the artifact compiled before the fixes. `results/localnet.json` and `negative.ts` come from the current source. Both TestNet tokens below already have no manager, so the open hook on `781672686` cannot reconfigure or destroy them.

## The flow on TestNet, with evidence

Registry: app [`778764613`](https://lora.algokit.io/testnet/application/778764613). Factory: app [`781672686`](https://lora.algokit.io/testnet/application/781672686), created in [`5OKR6NBB…ZBIA`](https://lora.algokit.io/testnet/transaction/5OKR6NBB2OBKJFGSNIPHUWDJMTZEM6G6EK7CQAAF3JEGJWHIZBIA) (round 70334934), app address `WVFQ3YISV5OV3JUHFTANJGLVTNXBLWSIG74RE6G6UDSZK5R5NEU2NC3ENA`.

### Flow A: one app call (A-1)

App call [`4ZFDEGKFLP4NZ3PO4JUQSITWGF2YIXPFG7VEC4H3IXJZASWLK3FA`](https://lora.algokit.io/testnet/transaction/4ZFDEGKFLP4NZ3PO4JUQSITWGF2YIXPFG7VEC4H3IXJZASWLK3FA), round 70334938, in a group of 2 (a payment to the factory, then the call). Its 4 inner transactions, in order:

1. `acfg` creates ASA [`781672690`](https://lora.algokit.io/testnet/asset/781672690) (manager and reserve = factory, URL `algorand://net:testnet/app/778764613?box=#arc89`);
2. `pay` of 130,100 µALGO from the factory to the registry account (the box MBR);
3. `appl` to `778764613`: `arc89_create_metadata` (selector `0x78407831`), Reversible Flags `0x02`, Irreversible Flags `0x82`, 260-byte body;
4. `acfg` on `781672690`: manager, freeze and clawback cleared, reserve kept.

Fees: 6,000 µALGO for the group (5,000 on the app call, which pays for its 4 inner transactions, plus 1,000 on the payment). Opcode budget (from simulate): 1,256 used of 1,400 pooled. The box reference for the registry box named by the ASA id was taken from a simulation of the same group (see finding 1).

### Flow B: create with a hash lock, then publish (B-4)

1. **Create**: app call [`HRS6MAW2GWCSEKHWQNVLIUP6NKANNAW5P632R3VHXW67IDUHAHRQ`](https://lora.algokit.io/testnet/transaction/HRS6MAW2GWCSEKHWQNVLIUP6NKANNAW5P632R3VHXW67IDUHAHRQ), round 70334940, grouped with payment `BMD7GHW6VUIGGUEBQG5CLTJHSPUHBAZQTUMU6JFW3KYYIUFHN2DA` (`results/testnet.json` records the payment's id as `createTxid`). One inner `acfg` creates ASA [`781672705`](https://lora.algokit.io/testnet/asset/781672705) with `am` = `40c53ae72796ade316e8fd7f7d65a287ffa8dfc77266ec8c67c6da914b38dd7c`, the ARC-89 hash of the body to come, computed with the SDK's `computeMetadataHash`. Fees: 3,000 µALGO.
2. **Publish**: app call [`KRVR4ZPTOF66YFPGWDHVERFVTO3F7X3CP5GA5N4I54WHK7Q4KMVQ`](https://lora.algokit.io/testnet/transaction/KRVR4ZPTOF66YFPGWDHVERFVTO3F7X3CP5GA5N4I54WHK7Q4KMVQ), round 70334965, with 3 inner transactions: the 130,100 µALGO box MBR payment, `arc89_create_metadata` with the immutable flag, and the `acfg` that clears the manager. Fees: 5,000 µALGO. Because the ASA id already exists, the box reference is exact; no guessing.

### What is on chain now

Read on 19 Dec 2026 from TestNet algod and indexer:

| | ASA `781672690` (flow A) | ASA `781672705` (flow B) |
|---|---|---|
| Manager / freeze / clawback | none / none / none | none / none / none |
| Reserve | factory app address | factory app address |
| `am` | not set | `40c53ae7…dd7c` |
| Registry box | 311 bytes: 51-byte header + 260-byte body | 311 bytes: 51-byte header + 260-byte body |
| Header flags (identifiers, reversible, irreversible) | `0x80`, `0x02`, `0x82` | `0x80`, `0x02`, `0x82` |
| Metadata hash in the header | `4b32962a…` | `40c53ae7…`, equal to the ASA's `am` |
| `arc89_is_metadata_immutable` | true | true |
| `properties.arc-62.application-id` in the body | `781672686` | `781672686` |
| `arc62_get_circulating_supply` on `781672686` (simulated) | 0 | 0 |
| Metadata URI | `algorand://net:testnet/app/778764613?box=AAAAAC6XYPI#arc89` | `algorand://net:testnet/app/778764613?box=AAAAAC6XYQE#arc89` |

The circulating supply is 0 because the factory still holds the whole supply of both test tokens: there is no sale in this prototype.

`run.ts` also checked, after each token, with the SDK's reader: the body read back equals the body written, `hashMatches` is true and `arc62AppId` is `781672686`.

### ARC-62: which app answers

The ARC-62 application of these tokens is the factory itself, `781672686`. It is declared in the ARC-89 body under `properties["arc-62"]["application-id"]`, with Reversible Flag bit 1 set, and the factory implements `arc62_get_circulating_supply` as a read-only method.

The Foundation's ARC-62 singleton (`3749374065` on MainNet, `774666409` on TestNet, per the ARC-62 reference implementation section) is not used. Simulated on TestNet, `774666409` answers `ERR:configNotExist` for both tokens: they were never registered there, and registering requires the ASA manager, which these tokens no longer have. ARC-62 does not mandate which application exposes the getter; the editor confirmed in [#356](https://github.com/algorandfoundation/ARCs/pull/356#issuecomment-7843900082) that the singleton is recommended for ASAs without an application of their own, and that an ASA that has one may use it. For these tokens the ARC-62 client fallback, `total - reserve_balance`, gives the same number as the factory's getter, because the reserve is the factory.

## Costs per token

| Variant | Network | Body (bytes) | Opcode budget used / pooled | Top-level txns | Inner txns | Fees (µALGO) | MBR locked (µALGO) |
|---|---|---|---|---|---|---|---|
| A-1, one call, immutable at creation | TestNet | 260 | 1,256 / 1,400 | 2 | 4 | 6,000 | 130,100 box + 100,000 ASA |
| A-2, one call, `arc89_set_immutable` separately | LocalNet | 257 | 1,796 / 2,100 | 2 | 5 | 7,000 | 128,900 + 100,000 |
| A-3, one call, hash lock (`am` set) | LocalNet | 257 | 1,257 / 1,400 | 2 | 4 | 6,000 | 128,900 + 100,000 |
| B-4, create + publish | TestNet | 260 | publish 1,167 / 1,400 (LocalNet) | 2 + 2 | 1 + 3 | 3,000 + 5,000 | 130,100 + 100,000 |
| A-8, 2,968-byte body | LocalNet | 2,968 | 1,503 / 2,100 | 2 | 5 | 7,199 | 1,213,300 + 100,000 |
| A-9, 4,062-byte body | LocalNet | 4,062 | 1,767 / 2,100 | 2 | 5 | 7,418 | 1,650,900 + 100,000 |

- Box MBR = 2,500 + 400 × (8 + 51 + body bytes) µALGO, from the registry parameters (`FLAT_MBR` 2,500, `BYTE_MBR` 400, key 8, header 51). The body was 3 bytes shorter in our LocalNet run because the factory's app id there had 6 digits instead of 9 (a fresh LocalNet gives shorter ids, so a shorter body).
- The ASA's 100,000 µALGO sits on the factory, which holds the ASA. Neither amount comes back while the ASA exists, because immutable metadata cannot be deleted.
- The larger bodies pull in one extra inner transaction (700 more pooled budget): an opcode budget call that the registry issues itself, paid through fee pooling.
- The registry accepts up to 4,094 bytes of body in the create call itself (`FIRST_PAYLOAD_MAX_SIZE` on `778764613`); larger bodies need extra-payload calls, which this prototype does not exercise.

## Implementation notes (and the #356 discussion)

Posted in [#356 on 18 Dec 2026](https://github.com/algorandfoundation/ARCs/pull/356#issuecomment-7840694144); the editor (`cusma`) [replied point by point](https://github.com/algorandfoundation/ARCs/pull/356#issuecomment-7843900082) the same day.

1. **Single-call create + register needs the box reference before the ASA id exists.** The registry box is named by the ASA id, and the id is the transaction counter at the time the ASA is created, so an id taken from a simulation goes stale as soon as other transactions land before it. Reproduced on LocalNet: three transactions between simulation and submission give `invalid Box reference` (A-6). Padding the group with `pad()` calls that carry 7 candidate box references each worked (A-7: the real id was the guess + 3; 4 top-level transactions, 8,000 µALGO), but it uses group slots and only covers a window. On MainNet the counter moved by 31 to 153 per round over 8 consecutive rounds read on 19 Dec 2026. The two-step flow B avoids guessing. In a factory that pins the registry app id and rejects a zero `am`, the registry's `am` check makes the permissionless second step trustless (finding 1b). This prototype does neither: see [Limits](#limits-and-open-questions). In #356 the editor said a non-normative note on this will be added to the spec.

   1b. **Hash lock.** Against the real registry, a `publish` with a different body is rejected with `ERR:asaMetadataHashMismatch` (LocalNet, B-5). With the registry pinned and a nonzero `am`, whoever calls step 2 cannot change what the launcher committed to.

2. **An `AssetConfig` that clears all four role addresses is a destroy.** A factory that is creator, manager and holder of the whole supply is allowed to destroy, so the ASA is gone (LocalNet, `trap` row: the asset no longer exists). Keeping one role set avoids it; this prototype keeps the reserve. In #356 the editor noted that clearing the manager is an ASA management choice, not an ARC-89 requirement, which we agree with. We clear it so that nobody can reconfigure the ASA later, and keep this note for others who make the same choice.

3. **Box I/O budget and argument surcharge.** Expected protocol behavior; no spec change needed. Measured on LocalNet (consensus v43, the same protocol TestNet runs):
   - Each box reference in the group grants 2,048 bytes of box I/O (since consensus v41). The registry box holds the 51-byte header plus the body, so one reference covers bodies up to 1,997 bytes; a 1,998-byte body fails with `write budget exceeded (2049 > 2048)`. Above that, add one empty box reference per further 2,048 bytes. **Correction:** in #356 we wrote "above ~960 bytes"; that figure came from sizing references at 1,024 bytes, which `run.ts` still does (it over-provisions, which is harmless).
   - Application arguments above 2,048 bytes pay a surcharge of 0.1 µALGO per byte at the current minimum fee (consensus v42 and later). When a factory relays the body to the registry, both calls carry it and both pay: with a 2,968-byte body (A-8), the group paid 7,199 µALGO instead of the 7,000 that the same group with a short body pays, about twice the surcharge of a single call carrying that body.

4. **ARC-62 discovery for native (non-ARC-3) metadata.** We read the app id from `properties["arc-62"]["application-id"]`, as the SDK does. The registry's by-key getters reach only top-level keys, so an AVM consumer reading `properties` needs two `json_ref` steps (`arc-62`, then `application-id`). The editor confirmed this, and that ARC-89 is optimized for algod clients (the AVM path is a plus). ARC-62 does not mandate which app exposes `arc62_get_circulating_supply` (see "ARC-62: which app answers" above). As the editor confirmed and the spec states, once ARC-89 is final the ARC-89 lookup is the primary discovery pattern for ARC-20 and ARC-62, with ARC-2 as the fallback, and an ARC-89 record prevails over an ARC-2 note that disagrees.

5. **npm `latest` dist-tag.** `@algorandfoundation/asa-metadata-registry-sdk@latest` resolves to the `0.0.1-beta.0` placeholder; the working SDK is `1.0.0-beta.13` under the `main` tag. The editor noted that the TS SDK is work in progress until the final release.

## Negative tests

`negative.ts` runs on LocalNet only, against the current source, with 2 ALGO of cushion on the factory (so the checks must hold even when the factory could pay). It passes when all three calls are refused with the expected assertion:

1. `create` paying 99,999 µALGO, under the ASA minimum balance: refused with `pay the ASA MBR`.
2. `launch` asking the factory to pay a 1 ALGO box MBR while paying only 0.1 ALGO: refused with `pay the ASA and registry box MBR`, before any inner transaction.
3. `clearAllRoles` from an account that is not the factory's creator: refused with `test hook: creator only`.

Result on 19 Dec 2026: all three refused. It does not cover `publish`: the factory forwards that payment in full to the registry, which refuses an MBR payment below the box MBR (the ARC-89 `mbr_delta_payment` rule).

## The safe variant: Arc89LaunchSafe

`safe.algo.ts` keeps flow B (launch with a hash lock, publish later) and closes its gaps. It is immutable (no update, no delete, no admin) and has five methods:

- `createApplication()`: the registry app id (`REGISTRY`) and the publish window in rounds (`PUBLISH_WINDOW`) are template variables, so they are part of the program bytes. Creation refuses a window outside 1 to 1,000,000 rounds and a registry app that does not exist.
- `launch(pay, name, unitName, am)`: takes exactly 122,100 µALGO (the ASA minimum balance plus the pending box), refuses a zero `am`, and sets the ASA URL itself from the registry's `arc89_get_metadata_partial_uri` plus `#arc89`. Manager and reserve are the factory; no freeze, no clawback.
- `publish(pay, asset, metadata)`: open to anyone, until the window closes. It asks the registry for its quote (`arc89_get_metadata_mbr_delta`), requires the payment to equal it, forwards exactly that, writes the metadata as immutable, clears the manager, and returns the pending box's 22,100 µALGO to the caller. The registry refuses any body whose hash differs from `am`, so the publisher cannot change what the launcher committed to.
- `abandon(asset)`: after the window, anyone may call it. The factory destroys the ASA (it is creator and manager and still holds the whole supply, which no method moves) and refunds the launcher the full 122,100 µALGO. That is above the 0.1 ALGO a closed account must receive, so the launcher closing their account cannot block it. A token either gets its committed metadata or stops existing.
- `arc62_get_circulating_supply(asset_id)`: `total` minus the factory's balance, only for ASAs this factory created.

Checks in `safe.ts` (LocalNet, 20 Dec 2026, all 22 pass): creation with a zero window, an oversized window or a missing registry is refused; launch with a zero `am`, 1 µALGO under or over, or paid by another account is refused; the URL comes from the registry; a body that does not match `am` is refused by the registry (`ERR:asaMetadataHashMismatch`); publish 1 µALGO under or over the quote, or paid by another account, is refused; a stranger publishes the committed body (manager cleared, reserve still the factory, body and hash match, metadata immutable, the factory ends 22,100 µALGO lighter and the publisher gets it back); a second publish is refused; abandon inside the window and publish after it are refused; abandon after the window destroys the ASA and refunds the launcher exactly 122,100 µALGO; publish or abandon after that is refused; the getter answers for its own token and refuses a foreign ASA; at the end the factory holds no boxes and sits exactly at its minimum balance.

What it still does not do: tokens cannot be distributed before `publish` (a launch factory with a bonding curve must also block trading until then); bodies are single-page (up to 4,094 bytes in one call); the flags are fixed (ARC-62 declared, immutable), so `am` must be computed with them; the ARC-62 getter does not subtract burned or locked supply; it was reviewed by a second model (findings in Qwoop's private audit notes) but not audited, and has not run on TestNet.

## Limits and open questions

- **Flow A is not safe on MainNet as is.** It depends on guessing the ASA id. A launch factory should use flow B, or another way to know the box name before the call.
- **Flow B: the registry is not pinned.** `publish` takes the registry as a call argument and forwards the payment to it. Anyone can call it first with an app of their own as "registry" and a 0 ALGO payment: the factory then clears the manager, and the ASA is left without metadata in the real registry, for good. `create` also accepts a zero `am`, which turns the hash lock off. A production factory must pin the registry app id at creation and reject a zero `am`; `Arc89LaunchSafe` does both.
- **Flow B liveness.** If nobody publishes the exact committed body, the ASA keeps the factory as manager and has no metadata. A production factory needs a fallback. `Arc89LaunchSafe` destroys the ASA after a publish window and refunds the launcher.
- **The getter is minimal.** `arc62_get_circulating_supply` returns `total` minus the factory's balance. It does not subtract burned (ARC-54) or locked supply, which a production factory would have to. For an ASA that does not exist or that the factory does not hold, it fails, as the Foundation's singleton does for an unknown ASA (checked by simulation on `781672686`).
- **Not run on TestNet:** A-2 (separate `arc89_set_immutable`) and A-3 (hash lock in one call) ran only on LocalNet; the TestNet deployer account ran out of spendable ALGO. The failed attempts are kept in `results/testnet.json`, which is the raw log and also holds an earlier failed `publish` of B-4, before it was completed with `--publish`.
- **The TestNet factory runs the original version** of the contract (see "Versions"): without the payment checks, anyone can make it spend its own balance, and anyone can call its test hook. Neither touches the two tokens above, which have no manager. Do not send ALGO to it.
- **Not checked:** how wallets and explorers display ARC-89 metadata for these tokens.
- **MainNet:** the registry's MainNet app id is still `TBD`. A factory has to receive it as a parameter at creation, or wait for the deployment. ARC-89 is in Last Call.

## Links

- ARC-89 discussion: [algorandfoundation/ARCs#356](https://github.com/algorandfoundation/ARCs/pull/356)
- Adoption entry: [algorandfoundation/ARCs#522](https://github.com/algorandfoundation/ARCs/pull/522)
- ARC-89 spec: [ARCs/arc-0089.md](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0089.md)
- ARC-62 spec: [ARCs/arc-0062.md](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0062.md)
- Registry reference implementation: [algorandfoundation/arc89](https://github.com/algorandfoundation/arc89) (AGPL-3.0; no code from it is included here, and LocalNet deploys the registry from the app spec bundled in the MIT-licensed SDK)

License: MIT.
