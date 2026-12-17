import { proposalHash, snapshotHash, voteNote } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { GENESIS } from '../lib/nodes'
import type { Proposal, SnapshotWallet } from '../lib/governance'
import { checkVote, shownProposalHash } from '../lib/voteGuard'

const GH = Uint8Array.from(atob(GENESIS.testnet as string), (c) => c.charCodeAt(0))
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const AT = 1_800_000_000
const H = 'c'.repeat(64)

/** The vote request as the API builds it, with one thing changed. */
const req = (o: { receiver?: string; amount?: bigint; fee?: bigint; close?: string; rekey?: string; note?: string } = {}) =>
  algosdk.encodeUnsignedTransaction(
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: me,
      receiver: o.receiver ?? me,
      amount: o.amount ?? 0n,
      note: new TextEncoder().encode(o.note ?? voteNote('qwoop.fun', 3n, 1, 'No', me, AT, H)),
      ...(o.close ? { closeRemainderTo: o.close } : {}),
      ...(o.rekey ? { rekeyTo: o.rekey } : {}),
      suggestedParams: { fee: o.fee ?? 0n, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 100n, genesisHash: GH, genesisID: 'test' },
    }),
  )

describe('checkVote: the vote request before the wallet sees it', () => {
  it('passes the honest request', () => {
    expect(() => checkVote(req(), me, '3', 1, 'No', AT, H, 'testnet')).not.toThrow()
  })
  it('refuses a payment, a close-out, a rekey or a fee hidden in it', () => {
    expect(() => checkVote(req({ receiver: thief, amount: 5_000_000n }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/refused/)
    expect(() => checkVote(req({ close: thief }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/refused/)
    expect(() => checkVote(req({ rekey: thief }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/refused/)
    expect(() => checkVote(req({ fee: 1000n }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/refused/)
  })
  it('refuses a vote for another option, proposal, wallet or time than the one clicked', () => {
    expect(() => checkVote(req({ note: voteNote('qwoop.fun', 3n, 0, 'Yes', me, AT, H) }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/another proposal or option/)
    expect(() => checkVote(req({ note: voteNote('qwoop.fun', 4n, 1, 'No', me, AT, H) }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/another proposal or option/)
    expect(() => checkVote(req({ note: voteNote('qwoop.fun', 3n, 1, 'No', me, AT + 1, H) }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/another proposal or option/)
    expect(() => checkVote(req({ note: `evil\nqwoop.fun vote${voteNote('qwoop.fun', 3n, 1, 'No', me, AT, H).slice('qwoop.fun vote'.length)}` }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/another proposal or option/)
  })
  it('refuses a vote that signs another proposal hash than the proposal shown', () => {
    expect(() => checkVote(req({ note: voteNote('qwoop.fun', 3n, 1, 'No', me, AT, 'd'.repeat(64)) }), me, '3', 1, 'No', AT, H, 'testnet')).toThrow(/another proposal or option/)
  })
  it('refuses another network', () => {
    expect(() => checkVote(req(), me, '3', 1, 'No', AT, H, 'mainnet')).toThrow(/another Algorand network/)
  })
})

describe('shownProposalHash: the hash recomputed from the page', () => {
  const wallets: SnapshotWallet[] = [
    { address: me, power: '5000000', locks: [] },
    { address: thief, power: '1000000', locks: [] },
  ]
  const sHash = snapshotHash(wallets.map((w) => ({ owner: w.address, power: w.power })))
  const endsAt = AT + 7 * 86_400
  const base: Omit<Proposal, 'hash'> = {
    id: '3', author: me, kind: 'standard', quorumBps: 1_000, passBps: 5_000, title: 'Back a project', body: 'For or against.',
    options: [{ label: 'For', power: '0', votes: 0 }, { label: 'Against', power: '0', votes: 0 }, { label: 'Abstain', power: '0', votes: 0 }],
    snapshotRound: '1000', snapshotAt: AT, endsAt, minUnlockAt: endsAt, open: true, totalPower: '6000000', lockerAppId: '77', assetId: '3802719869', snapshotHash: sHash,
    votedPower: '0', createdAt: AT, outcome: null,
    result: { final: false, status: 'no-quorum', winner: null, quorumReached: false, turnoutBps: 0, forBps: null, implementNotBefore: null },
  }
  const hash = proposalHash({
    lockerAppId: 77n, assetId: 3_802_719_869n, author: me, kind: 'standard', quorumBps: 1_000, passBps: 5_000, title: base.title, body: base.body,
    options: ['For', 'Against', 'Abstain'], snapshotRound: 1000n, snapshotAt: AT, endsAt, totalPower: 6_000_000n, snapshotHash: sHash,
  })
  const prop = (o: Partial<Proposal> = {}): Proposal => ({ ...base, hash, ...o })

  it('matches the hash the API serves for the proposal shown', () => {
    expect(shownProposalHash(prop(), wallets)).toBe(hash)
    expect(shownProposalHash(prop(), [...wallets].reverse())).toBe(hash)
  })
  it('refuses a proposal whose text, options or times differ from what its hash covers', () => {
    expect(() => shownProposalHash(prop({ title: 'Back another project' }), wallets)).toThrow(/does not match its hash/)
    expect(() => shownProposalHash(prop({ options: [{ label: 'Against', power: '0', votes: 0 }, { label: 'For', power: '0', votes: 0 }, { label: 'Abstain', power: '0', votes: 0 }] }), wallets)).toThrow(/does not match its hash/)
    expect(() => shownProposalHash(prop({ endsAt: base.endsAt + 1 }), wallets)).toThrow(/does not match its hash/)
  })
  it('refuses a proposal whose kind or thresholds differ from what its hash covers', () => {
    expect(() => shownProposalHash(prop({ kind: 'critical' }), wallets)).toThrow(/does not match its hash/)
    expect(() => shownProposalHash(prop({ quorumBps: 500 }), wallets)).toThrow(/does not match its hash/)
    expect(() => shownProposalHash(prop({ passBps: 6_670 }), wallets)).toThrow(/does not match its hash/)
    expect(() => shownProposalHash(prop({ totalPower: '6000001' }), wallets)).toThrow(/does not match its hash/)
  })
  it('refuses a snapshot that differs from the one the proposal opened with', () => {
    expect(() => shownProposalHash(prop(), [{ ...wallets[0]!, power: '4999999' }, wallets[1]!])).toThrow(/snapshot shown/)
    expect(() => shownProposalHash(prop(), wallets.slice(0, 1))).toThrow(/snapshot shown/)
  })
  it('refuses a proposal from before the hashes', () => {
    expect(() => shownProposalHash(prop({ hash: null }), wallets)).toThrow(/before votes were bound/)
  })
})
