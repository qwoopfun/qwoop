# ARC-60 `signData` for Falcon-1024 accounts: reference code

A proposal in code for [ARC-60](https://github.com/algorandfoundation/ARCs/blob/main/ARCs/arc-0060.md) AUTH with Falcon-1024 (post-quantum) accounts, written next to the ARC-60 reference implementation so it can be compared line by line. Not a standard, not used in production: the shape is open for discussion in the ARCs repo.

## Why

Since consensus v42 an account's authorizing key can be Falcon-1024. ARC-60 covers Ed25519 only, and two things don't carry over:

- The address isn't the public key. algosdk 3.9 derives it from the scheme, a canonical salt and the 1,793-byte key (`addressFromPQKey`). Before the user signs, a dApp only has the 32-byte address.
- A verifier needs the scheme and the key to check the signature and to tie it to the account's authorizing address.

## Relation to ARCs#494

[ARCs#494](https://github.com/algorandfoundation/ARCs/pull/494) (open) adds an optional `scheme` to the request, with `falcon-1024-det` among its values, and makes `signer` the public key in that scheme's format. This code was written against the text on main and differs in one point: `signer` stays the 32-byte address and the response returns the scheme and the key, because a dApp holds only the address of a Falcon account before the first signature.

## What the code does

| File | What it is |
|---|---|
| `upstream.arc60wallet.api.ts` | The ARC-60 reference wallet (`assets/arc-0060/arc60wallet.api.ts` in algorandfoundation/ARCs at commit `eec7cd8`), copied unchanged except one comment line: an expired GitHub image link carrying a signed token, removed. CC0-1.0, like the ARCs repo. |
| `arc60.falcon.ts` | `authMessage()`: the AUTH bytes, built as the reference builds them today. `Arc60FalconWalletApi`: the wallet side for a Falcon-1024 key, with the reference's checks and errors in its order (signer, encoding, scope, JSON, domain, authenticatorData). `verifyArc60Auth()`: a dApp-side verifier for both key types, which the reference does not have. |
| `arc60.falcon.spec.ts` | 35 tests (node:test). |

The proposal, as the code implements it:

1. **Request:** `signer` stays the 32-byte account address.
2. **Response:** when the authorizing key is Falcon-1024 (a Falcon account, or any account rekeyed to one), the wallet adds `pqSigner = { scheme: "f1", publicKey }`.
3. **Bytes:** both key types sign the same AUTH payload. Today that is `SHA256(canonical data) || SHA256(authenticatorData)`, as in the reference code; [ARCs#357](https://github.com/algorandfoundation/ARCs/pull/357) appends the raw `authenticatorData` instead. Only `authMessage()` would change.
4. **Signature:** Falcon-1024, deterministic, compressed, the format algosdk uses for PQ transactions (at most 1,423 bytes, the library's compressed maximum).
5. **Verifier:** checks the domain against its own domain (never the one in the response), requires `authenticatorData` of at least 37 bytes with the user-present flag (can be turned off), derives the address from `scheme` and `publicKey` with the canonical salt, and compares it with the authorizing address: the account's `auth-addr` when it is rekeyed, otherwise `signer`. Ed25519 goes through libsodium, which refuses small-order keys (node:crypto accepts a forged signature on the identity point). Every input is type- and length-checked and read once. A new error, `ERROR_INVALID_SIGNATURE` (4611), covers a signature that does not verify.

## What the dApp still owns

The same as with Ed25519 today; the verifier does not do these for you:

- A single-use challenge (nonce) and an expiry inside `data`, checked against your own server state.
- The account address inside `data` (CAIP-122 `account_address`): the signed bytes do not include `signer`, so two accounts rekeyed to the same key could otherwise swap responses.
- The authorizing address read from a node you trust, on every sign-in: `auth-addr` if the account is rekeyed. Skipping this is not optional for a funded account: without it, the key the account used before a rekey would still be accepted.

## Tests

```
npm ci
npm test
```

Result on 20 Dec 2026, Node 24: 35 of 35 pass; `npm audit --omit=dev`: 0 vulnerabilities; `tsc --strict`: clean.

- **Ed25519 with the unchanged reference wallet:** its signature verifies with the shared verifier (so `authMessage()` builds the same bytes the reference signs); refused on another domain, with an altered signature, with an empty verifier domain, and for a small-order key (identity point, R = identity, S = 0).
- **Falcon wallet:** signs and verifies; the address equals algosdk's `addressFromPQKey`; accounts with a zero and a non-zero canonical salt both verify; the same request gives the same signature; refuses a signer that is not its own (or rekeyed to it), an invalid encoding before an invalid scope (as the reference does), bad JSON, a missing domain, and `authenticatorData` for another domain.
- **Falcon verifier refuses:** a verifier on another domain; a response signed for another domain; data changed after signing; a response for another account; another key signing in the account's name; an unknown scheme; a public key one byte short; a truncated signature; one flipped bit; an empty signature; a signature over the compressed maximum; one byte appended to the signature; `authenticatorData` changed after signing; no user-present flag; `authenticatorData` under 37 bytes; a Falcon signature presented without `pqSigner` (any length, including 64 bytes); wrong input types (a `Float64Array` signer, a missing public key, a signature as a plain array).
- **Rekeyed account:** an Ed25519 account rekeyed to the Falcon key verifies against its `auth-addr` and is refused without it; the account's old Ed25519 key is refused once the account is rekeyed.

## Open questions

- A `pqSigner` object, as here, flat `scheme` + `publicKey` fields, or an object mirroring algosdk's `pqsig` (with `salt`)? A verifier must enforce the canonical salt either way.
- Which AUTH payload is final: the hashed `authenticatorData` of the reference code or the raw one of #357.
- While ARC-60 is Draft, one domain-separation prefix for all key types (for example `"ARC60" || scope || ...`), so a signature can't be replayed across scopes or protocols.

## Not checked

- Whether any wallet exposes `signData` for Falcon accounts today.
- The maximum compressed signature length consensus v42 accepts (the code uses the library's 1,423 bytes).
- Very deeply nested JSON in `data`.
- There is no salt input to reject: the verifier always derives the canonical salt itself, so a non-canonical salt cannot be presented.

License: CC0-1.0, like the ARCs repo, so any of it can go into ARC-60 as is.
