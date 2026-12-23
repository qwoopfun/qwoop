# ARC-60 `signData` for Falcon-1024 accounts: reference code

Sample code for [ARC-60](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0060.md) AUTH with Falcon-1024 (post-quantum) accounts, in the shape of [ARCs#494](https://github.com/algorandfoundation/ARCs/pull/494), written next to the ARC-60 reference implementation so it can be compared line by line. Not a standard, not used in production.

## Why

Since consensus v42 an account's authorizing key can be Falcon-1024. ARC-60 covers Ed25519 only, and two things don't carry over:

- The address isn't the public key. algosdk 3.9 derives it from the scheme, a canonical salt and the 1,793-byte key (`addressFromPQKey`). The key cannot be worked out from the 32-byte address.
- A verifier needs the scheme and the key to check the signature and to tie it to the account's authorizing address.

## Relation to ARCs#494

[ARCs#494](https://github.com/algorandfoundation/ARCs/pull/494) (open) adds an optional `scheme` to the request, with `falcon-1024-det` among its values, and makes `signer` the public key in that scheme's format. This code follows it.

The dApp gets the key and the scheme when the wallet connects: [use-wallet](https://github.com/TxnLab/use-wallet) has an `emptySignature` for each account, which carries both, also for an account rekeyed to a Falcon key. A wallet that does not give it leaves the dApp with an address only, and a Falcon sign-in cannot start.

Until 23 December 2026 this folder had another shape: the 32-byte address in `signer`, and the key in the response as `pqSigner`.

## What the code does

| File | What it is |
|---|---|
| `upstream.arc60wallet.api.ts` | The ARC-60 reference wallet (`assets/arc-0060/arc60wallet.api.ts` in algorandfoundation/ARCs at commit `eec7cd8`), copied unchanged except one comment line: an expired GitHub image link carrying a signed token, removed. CC0-1.0, like the ARCs repo. |
| `arc60.falcon.ts` | `authMessage()`: the AUTH bytes, built as the reference builds them today. `Arc60FalconWalletApi`: the wallet side for a Falcon-1024 key, with the reference's checks and errors in its order (signer, encoding, scope, JSON, domain, authenticatorData). `verifyArc60Auth()`: a dApp-side verifier for both key types, which the reference does not have. |
| `arc60.falcon.spec.ts` | 36 tests (node:test). |

How it works:

1. **Request:** `signer` is the 1,793-byte Falcon-1024 public key and `scheme` is `falcon-1024-det`. Without `scheme` it is Ed25519.
2. **Wallet:** refuses any other scheme (`ERROR_UNSUPPORTED_SCHEME`) and any key but its own. It never signs with another scheme instead.
3. **Bytes:** both key types sign the same AUTH payload. Today that is `SHA256(canonical data) || SHA256(authenticatorData)`, as in the reference code; [ARCs#357](https://github.com/algorandfoundation/ARCs/pull/357) appends the raw `authenticatorData` instead. Only `authMessage()` would change.
4. **Signature:** Falcon-1024, deterministic, compressed, the format algosdk uses for PQ transactions (at most 1,423 bytes, the library's compressed maximum).
5. **Response:** the request's fields and the signature.
6. **Verifier:** checks the domain against its own domain (never the one in the response), requires `authenticatorData` of at least 37 bytes with the user-present flag (can be turned off), and ties the key to the account: the address derived from `signer` with the canonical salt (for Ed25519, `signer` itself) must be the account's authorizing address, its `auth-addr` when it is rekeyed. Ed25519 goes through libsodium, which refuses small-order keys (node:crypto accepts a forged signature on the identity point). Every input is type- and length-checked and read once.

Two errors are not in the reference code: `ERROR_UNSUPPORTED_SCHEME` is named in #494 without a number (4601 here, as in use-wallet), and `ERROR_INVALID_SIGNATURE` (4611) covers a signature that does not verify.

## What the dApp still owns

The same as with Ed25519 today; the verifier does not do these for you:

- A single-use challenge (nonce) and an expiry inside `data`, checked against your own server state.
- The account address inside `data` (CAIP-122 `account_address`): the response names a key, not an account, so two accounts rekeyed to the same key could otherwise swap responses.
- The authorizing address read from a node you trust, on every sign-in: `auth-addr` if the account is rekeyed. Skipping this is not optional for a funded account: without it, the key the account used before a rekey would still be accepted.

## Tests

```
npm ci
npm test
```

Result on 23 Dec 2026: 36 of 36 pass; `npm audit --omit=dev`: 0 vulnerabilities; `tsc --strict`: clean.

- **Ed25519 with the unchanged reference wallet:** its signature verifies with the shared verifier (so `authMessage()` builds the same bytes the reference signs); refused on another domain, with an altered signature, with an empty verifier domain, and for a small-order key (identity point, R = identity, S = 0).
- **Falcon wallet:** signs and verifies; the address equals algosdk's `addressFromPQKey`; accounts with a zero and a non-zero canonical salt both verify; the same request gives the same signature; refuses a signer that is not its own key (another Falcon key, or the 32-byte address), a missing or other scheme, an invalid encoding before an invalid scope (as the reference does), bad JSON, a missing domain, and `authenticatorData` for another domain.
- **Falcon verifier refuses:** a verifier on another domain; a response signed for another domain; data changed after signing; a response for another account; another key signing in the account's name, under its own key or this one; an unknown scheme; a public key one byte short; a truncated signature; one flipped bit; an empty signature; a signature over the compressed maximum; one byte appended to the signature; `authenticatorData` changed after signing; no user-present flag; `authenticatorData` under 37 bytes; a Falcon response with its scheme removed; the Falcon address presented as an Ed25519 key; wrong input types (a `Float64Array` signer, a missing signer, a signature as a plain array).
- **Rekeyed account:** an Ed25519 account rekeyed to the Falcon key verifies against its `auth-addr` and is refused without it; the account's old Ed25519 key is refused once the account is rekeyed.

## Open questions

- How a wallet gives the dApp the key and the scheme on connect: ARC-60 does not say.
- Which AUTH payload is final: the hashed `authenticatorData` of the reference code or the raw one of #357.
- While ARC-60 is Draft, one domain-separation prefix for all key types (for example `"ARC60" || scope || ...`), so a signature can't be replayed across scopes or protocols.

## Not checked

- This code against a live wallet. use-wallet documents Falcon `signData`; we have not run the two together.
- The maximum compressed signature length consensus v42 accepts (the code uses the library's 1,423 bytes).
- Very deeply nested JSON in `data`.
- There is no salt input to reject: the verifier always derives the canonical salt itself, so a non-canonical salt cannot be presented.

License: CC0-1.0, like the ARCs repo, so any of it can go into ARC-60 as is.
