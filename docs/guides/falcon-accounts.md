# Supporting Falcon accounts (Pera Quantum) in an Algorand dApp

Pera Quantum Accounts sign with Falcon-1024, the post-quantum signature Algorand supports natively
since consensus v42 (algod v5.0.0). When a Quantum Account connects to a dApp, Pera shows a "Limited
dApp Compatibility" warning: not every dApp supports these accounts yet. This guide is what we changed
on [Qwoop](https://qwoop.fun) so Falcon accounts can trade, sign in and vote, with the code that runs
in production and its tests. It is MIT, like the rest of this repository.

Tested with `algosdk` 3.9.0, `@algorandfoundation/falcon-wasm` 1.0.1 and `@txnlab/use-wallet` 5.4.3,
in December 2026. Wallet behavior can change: check it against your own logs.

## What is different

| | Ed25519 | Falcon-1024 |
|---|---|---|
| Signature field | `sig` (64 bytes) | `pqsig`: scheme, salt, public key (1,793 bytes) and signature (~1,280 bytes, at most 1,462) |
| Minimum fee | 1,000 µAlgo | 3,000 µAlgo: the base fee plus 2× the base fee ([fees](https://dev.algorand.co/concepts/transactions/fees/)) |
| Address | the 32-byte public key | a 32-byte hash derived from the scheme, salt and public key |

Both kinds of address look the same: you cannot tell a Falcon account from its address string. An
existing account can also be rekeyed to a Falcon key; its address stays and its auth address becomes
the Falcon key's address. See [post-quantum accounts](https://dev.algorand.co/concepts/accounts/post-quantum).

## 1. Know the account before you build

With use-wallet, the active account carries an empty signature that shows how it will sign. A Falcon
account answers with a `pqsig`, or with a logic signature delegated with a Falcon key:

```ts
import { decodeEmptySignature } from '@txnlab/use-wallet'

export function isFalconSignature(emptySignature: string | undefined): boolean {
  if (emptySignature === undefined) return false
  try {
    const fields = decodeEmptySignature(emptySignature)
    return fields.pqsig !== undefined || fields.lsig?.pqsig !== undefined
  } catch {
    return false
  }
}

// isFalconSignature(activeAccount?.emptySignature)
```

A wallet may not report it. Your backend should still handle a Falcon signature that arrives on a
transaction built without the Falcon fee (section 2).

Source: [`apps/web/lib/falcon.ts`](../../apps/web/lib/falcon.ts).

## 2. Pay the Falcon fee

A Falcon-signed transaction needs 2,000 µAlgo more than an Ed25519 one, on top of whatever else its fee
covers (inner transactions, a congested network).

- **When you know the account is Falcon**, add the 2,000 µAlgo before you assign the group id and before
  anyone signs: changing a fee afterwards changes the group id. In a group, fees are pooled, so it can
  go on the Falcon-signed transaction itself or on whichever transaction pays the group's fees.
- **When a Falcon signature arrives on a group built without it**, the group would be rejected for its
  fee. Our API answers `409 falcon_rebuild` and the site builds the group again with the extra fee.
- **On a lone transaction**, Pera raises the fee itself before signing (we have seen 3,000 µAlgo on
  transactions built with less). Your backend then gets back a transaction that is not byte-for-byte
  what you built.

If your backend checks that the wallet signed what it built (it should), allow only that one change:
a lone transaction, paid by the user who signs it, a Falcon signature, only the fee raised, by a capped
amount, every other field identical.

```ts
import algosdk from 'algosdk'

const MAX_OWN_RAISE = 10_000n // a few surcharges, never a drain

export function signedAsBuilt(stxn: algosdk.SignedTransaction, built: Uint8Array): bigint | null {
  const got = algosdk.encodeUnsignedTransaction(stxn.txn)
  if (Buffer.from(got).equals(Buffer.from(built))) return 0n
  const falcon = stxn.pqsig !== undefined || stxn.lsig?.pqsig !== undefined
  if (!falcon) return null
  const want = algosdk.decodeUnsignedTransaction(built)
  if (want.group !== undefined && want.group.some((b) => b !== 0)) return null // grouped: never
  const raise = stxn.txn.fee - want.fee
  if (raise <= 0n || raise > MAX_OWN_RAISE) return null
  const back = stxn.txn.toEncodingData()
  back.set('fee', want.fee)
  const same = algosdk.encodeUnsignedTransaction(algosdk.Transaction.fromEncodingData(back))
  return Buffer.from(same).equals(Buffer.from(built)) ? raise : null
}
```

A signed transaction that carries two signatures (`sig` and `pqsig`) never gets this far: algosdk
refuses to decode it. Use this only where the sender is the user who signs; a transaction that your
backend or a sponsor pays for must match byte for byte.

The raise changes the transaction id. Wait for, and report, the id of what the wallet signed
(`stxn.txn.txID()`), not the id of what you built.

Source: [`apps/api/src/routes/tx.ts`](../../apps/api/src/routes/tx.ts) (`signedAsBuilt`, `sentTxid`,
`checkSignature`). `Buffer` is Node's; in a browser or an edge runtime, compare the bytes yourself.

## 3. Sign-in and votes signed as a transaction

Many dApps sign people in with a 0 ALGO payment to the signer's own address: a single-use nonce in the
note, never sent. Built with fee 0 and no group, it cannot enter a block on its own. The server still
checks every field: type, sender, receiver, amount 0, no close-to, no rekey, no group, no lease, the
genesis hash, and the exact note, with a nonce that is used once and expires.

Pera now puts 3,000 µAlgo on that transaction for a Falcon account, so a strict `fee === 0` check
refuses every Falcon sign-in. It refused all of ours on 19 Dec 2026, until we changed the rule:

```ts
import algosdk from 'algosdk'

export const PQ_SIGN_FEE_MAX = 10_000n // 0.01 ALGO
export const SIGN_WINDOW_ROUNDS = 1_000n // the window algod suggests, which we build with

export function signFeeOk(stxn: algosdk.SignedTransaction): boolean {
  const t = stxn.txn
  if (t.fee === 0n) return true
  // a Falcon signature and nothing else
  const pqOnly = stxn.pqsig !== undefined && stxn.sig === undefined && stxn.msig === undefined && stxn.lsig === undefined
  return pqOnly && t.fee <= PQ_SIGN_FEE_MAX && t.lastValid >= t.firstValid && t.lastValid - t.firstValid <= SIGN_WINDOW_ROUNDS
}
```

The cost: with a fee, the signed transaction can enter a block until its last round. Anyone who has it
can send it once, at the signer's cost, and its note goes on chain. So:

- never store or log signed sign-ins;
- build them with the shortest window your users can sign within. We use algod's default, 1,000
  rounds, because some phones take minutes to come back from the wallet app; shorter is better if
  yours allow it;
- if you publish signed votes so anyone can recount, hold back the ones that carry a fee until the
  chain is past their last round:

```ts
export function publicSignedTxn(b64: string, round: bigint): string | null {
  try {
    const t = algosdk.decodeSignedTransaction(Buffer.from(b64, 'base64')).txn
    return t.fee === 0n || round > t.lastValid ? b64 : null
  } catch {
    return null
  }
}
```

We pass the indexer's round, which can be behind the chain but never ahead of it, so a vote is shown
late, never early.

These checks take native Ed25519 (`sig`) and native Falcon (`pqsig`) signatures only. Multisig and
logic signatures, including one delegated with a Falcon key, are refused as unsupported for sign-in
and votes.

Source: [`apps/api/src/signature.ts`](../../apps/api/src/signature.ts) (`signFeeOk`, `publicSignedTxn`),
[`apps/api/src/routes/auth.ts`](../../apps/api/src/routes/auth.ts).

## 4. Verify a Falcon signature

Check four things: the transaction carries one signature, the scheme is Falcon-1024, the public key
derives to the account's signer, and the signature verifies over the transaction's bytes.

```ts
import algosdk from 'algosdk'
import { falcon1024 } from '@algorandfoundation/falcon-wasm'
// ed25519Verify: node:crypto verify over the raw key (apps/api/src/session.ts)

export function signatureCheck(stxn: algosdk.SignedTransaction, signer: algosdk.Address): 'ok' | 'invalid' | 'unsupported' {
  // one signature, of one kind: a second one next to it would never be checked
  const kinds = [stxn.sig, stxn.pqsig, stxn.msig, stxn.lsig].filter((k) => k !== undefined).length
  if (kinds > 1) return 'invalid'
  const msg = stxn.txn.bytesToSign()
  if (stxn.sig !== undefined) return ed25519Verify(signer.publicKey, msg, stxn.sig) ? 'ok' : 'invalid'
  const pq = stxn.pqsig
  if (pq === undefined) return 'unsupported' // multisig and logic signatures
  if (!Buffer.from(pq.sch).equals(Buffer.from(algosdk.FALCON_1024_SCHEME))) return 'unsupported'
  let derived: algosdk.Address
  try {
    derived = algosdk.addressFromPQSig(pq) // throws on a salt that is not the canonical one
  } catch {
    return 'invalid'
  }
  if (!derived.equals(signer)) return 'invalid'
  try {
    return falcon1024.verifyCompressed(pq.pk, pq.sig, msg) ? 'ok' : 'invalid'
  } catch {
    return 'invalid'
  }
}
```

`signer` is the account's auth address when it is rekeyed (`authAddr` from algod), otherwise the
account itself. If algod cannot answer, refuse: an old key of a rekeyed account must not get in.

Source: [`apps/api/src/signature.ts`](../../apps/api/src/signature.ts) (`signatureCheck`,
`accountSigner`).

## 5. Sizes

A Falcon signature adds about 3.1 KB to a transaction (the public key and the signature), about 4,300
characters of base64. A signed payment with a short note comes to 4,400 to 4,700 characters; with our
longest vote note (~600 bytes), about 5,600; with a full 1 KB note or large app arguments, more than
6,000. Request body limits and database columns sized for Ed25519 refuse it. Our sign-in route takes
up to 8,000 characters and the vote route 6,000, because our vote notes are bounded.

## 6. Test it without a wallet

You can make a Falcon account in a unit test:

```ts
import algosdk from 'algosdk'
import { falcon1024 } from '@algorandfoundation/falcon-wasm'

const { publicKey, privateKey } = falcon1024.generateKey()
const acct = algosdk.addressWithSignersFromRawFalcon1024Signer({
  falcon1024PublicKey: publicKey,
  falcon1024Signer: async (m: Uint8Array) => falcon1024.signCompressed(privateKey, m),
})
// txn: any algosdk.Transaction whose sender is acct.addr
const [blob] = await acct.txnSigner([txn], [0])
```

A second argument (an address) makes the key sign for an account rekeyed to it. On LocalNet, Falcon
signatures need algod 5.0.0 or later.

Our tests cover a native Falcon account, an account rekeyed to a Falcon key, a key signing for someone
else, a changed signature or transaction, another scheme, two signatures in one transaction, and the
fee rules above: [`apps/api/test/falcon-signin.test.ts`](../../apps/api/test/falcon-signin.test.ts).

## Checklist

- [ ] Detect a Falcon account before you build (`emptySignature`), and handle one you did not detect.
- [ ] Add 2,000 µAlgo per Falcon-signed transaction, before the group id is assigned.
- [ ] Accept a capped, fee-only raise on a lone transaction that the user pays and signs with Falcon,
      and follow the id of what was signed.
- [ ] Sign-in and votes: check every field, take a small fee from a Falcon signature only, never store
      sign-ins, publish a vote that carries a fee only after its last round.
- [ ] Verify `pqsig`: one signature, the scheme, derived address = signer (the auth address if
      rekeyed), the signature itself.
- [ ] Raise body and column limits to fit a Falcon signature (6,000 to 8,000 characters of base64).
- [ ] Unit-test with a generated Falcon key.

Questions or corrections: open an issue on [qwoopfun/qwoop](https://github.com/qwoopfun/qwoop/issues).
