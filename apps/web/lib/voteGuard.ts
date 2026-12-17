import { proposalHash, snapshotHash } from '@qwoop/market'
import algosdk from 'algosdk'
import { NETWORK } from './api'
import { decodeExact } from './exactTxn'
import type { Proposal, SnapshotWallet } from './governance'
import { GENESIS } from './nodes'

const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))

/**
 * The hash a vote on `p` signs, recomputed from what the page shows: the proposal's kind and
 * thresholds, its text, options and times, and every wallet of its snapshot. It must equal the hash
 * the API serves, so a signature always covers the proposal the voter read (Neon review, 16 Dec).
 */
export function shownProposalHash(p: Proposal, wallets: readonly SnapshotWallet[]): string {
  if (p.hash === null || p.snapshotHash === null) {
    throw new Error('This proposal opened before votes were bound to its text, so it takes no votes. Nothing was signed.')
  }
  const sHash = snapshotHash(wallets.map((w) => ({ owner: w.address, power: w.power })))
  if (sHash !== p.snapshotHash) throw new Error('The snapshot shown does not match this proposal. Reload the page. Nothing was signed.')
  const h = proposalHash({
    lockerAppId: BigInt(p.lockerAppId),
    assetId: BigInt(p.assetId),
    author: p.author,
    kind: p.kind,
    quorumBps: p.quorumBps,
    passBps: p.passBps,
    title: p.title,
    body: p.body,
    options: p.options.map((o) => o.label),
    snapshotRound: BigInt(p.snapshotRound),
    snapshotAt: p.snapshotAt,
    endsAt: p.endsAt,
    totalPower: BigInt(p.totalPower),
    snapshotHash: sHash,
  })
  if (h !== p.hash) throw new Error('The proposal shown does not match its hash. Reload the page. Nothing was signed.')
  return h
}

/**
 * The vote transaction is checked here before the wallet sees it, like the sign-in (lib/signInGuard.ts):
 * a compromised API must not slip a real payment, a close-out or a rekey into a "vote" prompt, nor a
 * vote for another option than the one clicked. It must be a 0 ALGO payment from the account to
 * itself, fee 0 (so no block takes it), alone, on this site's network, with the vote note naming this
 * proposal and its hash (shownProposalHash: the proposal as shown), this option and this wallet.
 */
export function checkVote(blob: Uint8Array, me: string, proposalId: string, option: number, label: string, at: number, hash: string, network: string = NETWORK): void {
  const t = decodeExact(blob)
  if (t === null) throw new Error('The vote request is not a transaction the site can read. Nothing was signed.')
  const p = t.payment
  const ok =
    t.type === algosdk.TransactionType.pay &&
    p !== undefined &&
    t.sender.toString() === me &&
    p.receiver.toString() === me &&
    p.amount === 0n &&
    t.fee === 0n &&
    p.closeRemainderTo === undefined &&
    t.rekeyTo === undefined &&
    t.group === undefined
  if (!ok) throw new Error('The vote request was not a free 0 ALGO note to yourself, so the site refused it. Nothing was signed.')
  const note = new TextDecoder().decode(t.note)
  const body = `\nproposal: ${proposalId}\nproposal sha256: ${hash}\noption: ${option + 1}. ${label}\naddress: ${me}\nat: ${at}\nThis transaction pays nothing and is never sent.`
  if (!/^[a-z0-9.-]+ vote$/i.test(note.slice(0, note.length - body.length)) || !note.endsWith(body)) {
    throw new Error('The vote request names another proposal or option than the one you picked, so the site refused it. Nothing was signed.')
  }
  const gh = GENESIS[network]
  if (gh !== undefined && toB64(t.genesisHash ?? new Uint8Array()) !== gh) throw new Error('The vote request is for another Algorand network. Nothing was signed.')
}
