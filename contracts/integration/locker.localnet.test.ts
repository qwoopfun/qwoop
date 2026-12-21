import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import * as fc from 'fast-check'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QwoopLockerClient } from '../clients/QwoopLockerClient'
import type { Signer } from '../deploy/deploy'
import { APP_ACCOUNT_MBR, LOCKER_FEES, deployLocker, extendLock, lockTokens, withdrawLock } from '../deploy/locker'
import { eventLogs, u64 } from './helpers'

/**
 * QwoopLocker on a real chain (AlgoKit LocalNet), deployed by deploy/locker.ts (the code the deploy
 * script runs), with real ASAs: the happy paths, the attacks, the exact MBR accounting, the
 * refused ASAs (clawback, frozen by default) and the L1 theft they close, the freeze / opt-out
 * caveats, and random lock / withdraw / extend sequences checked against a model.
 *
 * LocalNet may be shared with other test runs: the time checks keep wide margins around every
 * unlock time, and the clock only ever jumps forward by minutes.
 *
 * Run: npm run test:localnet -w @qwoop/contracts -- locker
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod

const MAX_LOCK_SECONDS = 3_652n * 86_400n
const LOCK_BOX_MBR = 2_500n + 400n * (1n + 8n + 64n)
const TOTAL_BOX_MBR = 2_500n + 400n * (1n + 8n + 8n)
const OPT_IN_COST = 100_000n + TOTAL_BOX_MBR
const LOCKED = 'Locked(uint64,address,uint64,uint64,uint64)'
const UNLOCKED = 'Unlocked(uint64,address,uint64,uint64)'
const EXTENDED = 'Extended(uint64,address,uint64,uint64)'
const OPTED_IN = 'AssetOptedIn(uint64)'

let dispenser: Signer
let deployer: Signer
let tick = 0
const note = (s = '') => `locker test ${s} ${tick++} ${Date.now()}`

async function funded(amount = algo(20).microAlgo): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}

async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
}

const latest = async () => {
  const s = await algod.status().do()
  return BigInt((await algod.block(s.lastRound).do()).block.header.timestamp)
}

/** Moves the block clock forward (dev mode adds the offset to the next block only). */
async function jump(seconds: number): Promise<void> {
  const before = await latest()
  await algod.setBlockOffsetTimestamp(seconds).do()
  try {
    await nextRound()
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
  expect(await latest()).toBeGreaterThanOrEqual(before + BigInt(seconds))
}

/** Jumps until the latest block timestamp is at least `t`. */
async function reach(t: bigint): Promise<void> {
  const now = await latest()
  if (now < t) await jump(Number(t - now) + 1)
}

const acct = (a: string | algosdk.Address) => algorand.account.getInformation(a)

async function holding(a: string | algosdk.Address, asset: bigint): Promise<bigint> {
  return (await algorand.asset.getAccountInformation(a, asset)).balance
}

async function createAsa(
  creator: Signer,
  o: { total?: bigint; clawback?: boolean; freeze?: boolean; defaultFrozen?: boolean } = {},
): Promise<bigint> {
  const r = await algorand.send.assetCreate({
    sender: creator,
    total: o.total ?? 10n ** 15n,
    decimals: 6,
    assetName: 'Lock Test',
    unitName: 'LKT',
    manager: creator,
    ...(o.clawback ? { clawback: creator } : {}),
    ...(o.freeze ? { freeze: creator } : {}),
    ...(o.defaultFrozen ? { defaultFrozen: true } : {}),
    note: note('asa'),
  })
  return r.assetId
}

/** Opts `to` into the ASA and sends it `amount` from `from`. */
async function give(from: Signer, to: Signer, asset: bigint, amount: bigint): Promise<void> {
  try {
    await algorand.send.assetOptIn({ sender: to, assetId: asset, note: note('optin') })
  } catch {
    // already opted in
  }
  if (amount > 0n) await algorand.send.assetTransfer({ sender: from, receiver: to, assetId: asset, amount, note: note('give') })
}

/** The locker's ALGO: balance and minimum balance, which must always be equal (it holds no spare ALGO). */
async function appAlgo(locker: QwoopLockerClient): Promise<{ balance: bigint; minBalance: bigint }> {
  const i = await acct(locker.appAddress)
  return { balance: i.balance.microAlgo, minBalance: i.minBalance.microAlgo }
}

async function expectAppAlgo(locker: QwoopLockerClient, assets: number, open: number): Promise<void> {
  const want = APP_ACCOUNT_MBR + BigInt(assets) * OPT_IN_COST + BigInt(open) * LOCK_BOX_MBR
  expect(await appAlgo(locker)).toEqual({ balance: want, minBalance: want })
}

const getLock = async (locker: QwoopLockerClient, id: bigint) => {
  const r = (await locker.send.getLock({ args: { id } })).return!
  return { owner: r.owner, asset: r.asset, amount: r.amount, unlockAt: r.unlockAt, createdAt: r.createdAt }
}
const total = async (locker: QwoopLockerClient, asset: bigint) => (await locker.send.totalLocked({ args: { asset } })).return!

/**
 * One `lock` call with the transactions an attacker chooses. By default it is a valid lock of
 * `amount` from `sender`; `axfer` / `pay` replace either transaction.
 */
function lockRaw(
  locker: QwoopLockerClient,
  o: {
    sender: Signer
    asset: bigint
    amount?: bigint
    unlockAt: bigint
    axfer?: Promise<algosdk.Transaction>
    pay?: Promise<algosdk.Transaction>
  },
) {
  return locker.send.lock({
    sender: o.sender,
    args: {
      axfer:
        o.axfer ??
        algorand.createTransaction.assetTransfer({ sender: o.sender, receiver: locker.appAddress, assetId: o.asset, amount: o.amount ?? 1_000n, note: note('ax') }),
      pay: o.pay ?? algorand.createTransaction.payment({ sender: o.sender, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('pay') }),
      unlockAt: o.unlockAt,
    },
    staticFee: microAlgo(LOCKER_FEES.lock),
    populateAppCallResources: true,
    note: note('lock'),
  })
}

const LOCK_METHOD = algosdk.ABIMethod.fromSignature('lock(axfer,pay,uint64)uint64')

/** A bare `lock` app call with no transaction arguments of its own: it reads whatever sits right before it. */
function rawLockCall(locker: QwoopLockerClient, sender: Signer, unlockAt: bigint) {
  return algorand.createTransaction.appCall({
    sender,
    appId: locker.appId,
    args: [LOCK_METHOD.getSelector(), u64(unlockAt)],
    staticFee: microAlgo(1_000),
    note: note('rawlock'),
  })
}

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(50).microAlgo)
})

afterAll(async () => {
  await algod.setBlockOffsetTimestamp(0).do()
})

// ------------------------------------------------------------ the app itself

describe('QwoopLocker deploy, on LocalNet', () => {
  let locker: QwoopLockerClient
  beforeAll(async () => {
    locker = await deployLocker(algorand, { deployer, note: note('deploy') })
  })

  it('holds only its account MBR, names its version and quotes the real costs', async () => {
    await expectAppAlgo(locker, 0, 0)
    expect((await locker.send.version()).return).toBe('qwoop-locker/2')
    expect((await locker.send.lockBoxMbr()).return).toBe(LOCK_BOX_MBR)
    expect((await locker.send.optInCost()).return).toBe(OPT_IN_COST)
    expect(await locker.state.global.lockCount()).toBe(0n)
    expect(await locker.state.global.openLocks()).toBe(0n)
  })

  it('cannot be updated, deleted, opted into or closed out, by the creator or anyone', async () => {
    const stranger = await funded()
    for (const who of [deployer, stranger]) {
      await expect(
        algorand.send.appUpdate({ sender: who, appId: locker.appId, approvalProgram: '#pragma version 10\nint 1', clearStateProgram: '#pragma version 10\nint 1' }),
      ).rejects.toThrow()
      await expect(algorand.send.appDelete({ sender: who, appId: locker.appId })).rejects.toThrow()
      await expect(algorand.send.appCall({ sender: who, appId: locker.appId, onComplete: algosdk.OnApplicationComplete.OptInOC })).rejects.toThrow()
      await expect(algorand.send.appCall({ sender: who, appId: locker.appId, onComplete: algosdk.OnApplicationComplete.CloseOutOC })).rejects.toThrow()
    }
    // a bare NoOp call (no method) is refused too
    await expect(algorand.send.appCall({ sender: stranger, appId: locker.appId, note: note('bare') })).rejects.toThrow()
  })

  it('has no global or local state an admin could hold: only the two counters', async () => {
    const params = (await algod.getApplicationByID(locker.appId).do()).params!
    expect(params.localStateSchema?.numUint ?? 0).toBe(0)
    expect(params.localStateSchema?.numByteSlice ?? 0).toBe(0)
    expect(params.globalStateSchema?.numByteSlice ?? 0).toBe(0)
    expect(params.globalStateSchema?.numUint).toBe(2)
  })
})

// ------------------------------------------------------------ happy paths

describe('QwoopLocker lock / extend / withdraw with real ASAs, on LocalNet', () => {
  let locker: QwoopLockerClient
  let issuer: Signer
  let alice: Signer
  let asset: bigint

  beforeAll(async () => {
    locker = await deployLocker(algorand, { deployer, note: note('deploy') })
    issuer = await funded()
    alice = await funded()
    asset = await createAsa(issuer)
    await give(issuer, alice, asset, 1_000_000n)
  })

  it('first lock of an ASA: opts in and locks in one group, emits the real ARC-28 events', async () => {
    const before = await acct(alice)
    const now = await latest()
    const unlockAt = now + 600n
    const r = await locker
      .newGroup()
      .optIn({
        sender: alice,
        args: { pay: algorand.createTransaction.payment({ sender: alice, receiver: locker.appAddress, amount: microAlgo(OPT_IN_COST) }), asset },
        staticFee: microAlgo(LOCKER_FEES.optIn),
      })
      .lock({
        sender: alice,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: alice, receiver: locker.appAddress, assetId: asset, amount: 250_000n }),
          pay: algorand.createTransaction.payment({ sender: alice, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR) }),
          unlockAt,
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
      .send({ populateAppCallResources: true })
    expect(r.returns[1]).toBe(0n)

    // the optIn call's event, and the lock's event with the compiled layout
    const optInLogs = eventLogs(r.confirmations[1].logs, OPTED_IN)
    expect(optInLogs).toHaveLength(1)
    expect(optInLogs[0].readBigUInt64BE(0)).toBe(asset)
    const ev = eventLogs(r.confirmations[4].logs, LOCKED)
    expect(ev).toHaveLength(1)
    expect(ev[0].length).toBe(8 + 32 + 8 + 8 + 8)
    expect(ev[0].readBigUInt64BE(0)).toBe(0n)
    expect(algosdk.encodeAddress(ev[0].subarray(8, 40))).toBe(alice.toString())
    expect(ev[0].readBigUInt64BE(40)).toBe(asset)
    expect(ev[0].readBigUInt64BE(48)).toBe(250_000n)
    expect(ev[0].readBigUInt64BE(56)).toBe(unlockAt)

    const rec = await getLock(locker, 0n)
    expect(rec.owner).toBe(alice.toString())
    expect(rec.asset).toBe(asset)
    expect(rec.amount).toBe(250_000n)
    expect(rec.unlockAt).toBe(unlockAt)
    expect(rec.createdAt).toBeGreaterThanOrEqual(now)
    expect(await holding(locker.appAddress, asset)).toBe(250_000n)
    expect(await holding(alice, asset)).toBe(750_000n)
    expect(await total(locker, asset)).toBe(250_000n)
    expect((await locker.send.isOptedIn({ args: { asset } })).return).toBe(true)
    await expectAppAlgo(locker, 1, 1)
    // alice paid the opt-in, the box and 2 + 1 + 1 + 1 + 1 fees (the optIn call carries the inner opt-in's fee)
    const after = await acct(alice)
    expect(before.balance.microAlgo - after.balance.microAlgo).toBe(OPT_IN_COST + LOCK_BOX_MBR + 1_000n + LOCKER_FEES.optIn + 1_000n + 1_000n + LOCKER_FEES.lock)
  })

  it('refuses an early withdrawal, extends, then refuses at the old time and pays out at the new one', async () => {
    const rec = await getLock(locker, 0n)
    await expect(withdrawLock(locker, { owner: alice, id: 0n, note: note('w') })).rejects.toThrow(/still locked/)

    const newUnlockAt = rec.unlockAt + 600n
    const ext = await locker.send.extend({ sender: alice, args: { id: 0n, newUnlockAt }, staticFee: microAlgo(LOCKER_FEES.extend), populateAppCallResources: true, note: note('ext') })
    const ev = eventLogs(ext.confirmation.logs, EXTENDED)
    expect(ev).toHaveLength(1)
    expect(ev[0].readBigUInt64BE(0)).toBe(0n)
    expect(algosdk.encodeAddress(ev[0].subarray(8, 40))).toBe(alice.toString())
    expect(ev[0].readBigUInt64BE(40)).toBe(rec.unlockAt)
    expect(ev[0].readBigUInt64BE(48)).toBe(newUnlockAt)
    expect((await getLock(locker, 0n)).unlockAt).toBe(newUnlockAt)

    await reach(rec.unlockAt + 60n)
    expect(await latest()).toBeLessThan(newUnlockAt - 60n)
    await expect(withdrawLock(locker, { owner: alice, id: 0n, note: note('w') })).rejects.toThrow(/still locked/)

    await reach(newUnlockAt)
    const before = await acct(alice)
    const w = await locker.send.withdraw({ sender: alice, args: { id: 0n }, staticFee: microAlgo(LOCKER_FEES.withdraw), populateAppCallResources: true, note: note('w') })
    const uev = eventLogs(w.confirmation.logs, UNLOCKED)
    expect(uev).toHaveLength(1)
    expect(uev[0].length).toBe(8 + 32 + 8 + 8)
    expect(uev[0].readBigUInt64BE(0)).toBe(0n)
    expect(algosdk.encodeAddress(uev[0].subarray(8, 40))).toBe(alice.toString())
    expect(uev[0].readBigUInt64BE(40)).toBe(asset)
    expect(uev[0].readBigUInt64BE(48)).toBe(250_000n)
    // both inner transactions in one inner group, fee 0, to the owner
    const inner = w.confirmation.innerTxns ?? []
    expect(inner).toHaveLength(2)
    for (const t of inner) expect(t.txn.txn.fee).toBe(0n)
    expect(algosdk.encodeAddress(inner[0].txn.txn.assetTransfer!.receiver.publicKey)).toBe(alice.toString())
    expect(algosdk.encodeAddress(inner[1].txn.txn.payment!.receiver.publicKey)).toBe(alice.toString())

    expect(await holding(alice, asset)).toBe(1_000_000n)
    expect(await holding(locker.appAddress, asset)).toBe(0n)
    expect(await total(locker, asset)).toBe(0n)
    const after = await acct(alice)
    expect(after.balance.microAlgo - before.balance.microAlgo).toBe(LOCK_BOX_MBR - LOCKER_FEES.withdraw)
    await expect(locker.send.getLock({ args: { id: 0n } })).rejects.toThrow(/unknown lock/)
    // the opt-in and the asset's total box stay for good
    await expectAppAlgo(locker, 1, 0)
  })

  it('a later lock of the same ASA pays only the box: no second opt-in', async () => {
    const before = await acct(alice)
    const id = await lockTokens(algorand, locker, { owner: alice, asset, amount: 5n, unlockAt: (await latest()) + 600n, note: note('relock') })
    expect(id).toBe(1n)
    const after = await acct(alice)
    // one axfer, one payment, one app call: three fees, and the box MBR
    expect(before.balance.microAlgo - after.balance.microAlgo).toBe(LOCK_BOX_MBR + 3_000n)
    await expectAppAlgo(locker, 1, 1)
  })
})

// ------------------------------------------------------------ attacks

describe('QwoopLocker attacks, on LocalNet', () => {
  let locker: QwoopLockerClient
  let issuer: Signer
  let alice: Signer
  let mallory: Signer
  let accomplice: Signer
  let asset: bigint
  let otherAsset: bigint
  let aliceLock: bigint
  let aliceUnlockAt: bigint

  beforeAll(async () => {
    locker = await deployLocker(algorand, { deployer, note: note('deploy') })
    issuer = await funded()
    alice = await funded()
    mallory = await funded()
    accomplice = await funded()
    asset = await createAsa(issuer)
    otherAsset = await createAsa(issuer)
    for (const a of [alice, mallory, accomplice]) {
      await give(issuer, a, asset, 1_000_000n)
      await give(issuer, a, otherAsset, 1_000_000n)
    }
    aliceUnlockAt = (await latest()) + 900n
    aliceLock = await lockTokens(algorand, locker, { owner: alice, asset, amount: 400_000n, unlockAt: aliceUnlockAt, note: note('alice') })
  })

  const later = async () => (await latest()) + 3_600n

  it('withdraw early: refused', async () => {
    await expect(withdrawLock(locker, { owner: alice, id: aliceLock, note: note() })).rejects.toThrow(/still locked/)
  })

  it('withdraw or extend someone else\'s lock: refused, before and after the unlock time', async () => {
    await expect(withdrawLock(locker, { owner: mallory, id: aliceLock, note: note() })).rejects.toThrow(/only the owner/)
    await expect(extendLock(locker, { owner: mallory, id: aliceLock, newUnlockAt: aliceUnlockAt + 10n, note: note() })).rejects.toThrow(/only the owner/)
  })

  it('extend to the same or an earlier time, or past 10 years: refused', async () => {
    await expect(extendLock(locker, { owner: alice, id: aliceLock, newUnlockAt: aliceUnlockAt, note: note() })).rejects.toThrow(/only later/)
    await expect(extendLock(locker, { owner: alice, id: aliceLock, newUnlockAt: aliceUnlockAt - 300n, note: note() })).rejects.toThrow(/only later/)
    await expect(
      extendLock(locker, { owner: alice, id: aliceLock, newUnlockAt: (await latest()) + MAX_LOCK_SECONDS + 3_600n, note: note() }),
    ).rejects.toThrow(/more than 10 years/)
    expect((await getLock(locker, aliceLock)).unlockAt).toBe(aliceUnlockAt)
  })

  it('lock with an unlock time now, in the past, or past 10 years: refused; just under 10 years: accepted', async () => {
    const now = await latest()
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: now })).rejects.toThrow(/in the future/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: now - 100n })).rejects.toThrow(/in the future/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: now + MAX_LOCK_SECONDS + 3_600n })).rejects.toThrow(/more than 10 years/)
    const id = (await lockRaw(locker, { sender: mallory, asset, amount: 1n, unlockAt: now + MAX_LOCK_SECONDS - 3_600n })).return!
    expect((await getLock(locker, id)).amount).toBe(1n)
  })

  it('lock amount 0: refused', async () => {
    await expect(lockRaw(locker, { sender: mallory, asset, amount: 0n, unlockAt: await later() })).rejects.toThrow(/nothing to lock/)
  })

  it('lock with an axfer of an ASA the locker never opted into: the transfer itself fails', async () => {
    await expect(lockRaw(locker, { sender: mallory, asset: otherAsset, unlockAt: await later() })).rejects.toThrow()
    expect((await locker.send.isOptedIn({ args: { asset: otherAsset } })).return).toBe(false)
  })

  it('lock with the optIn of one ASA and the transfer of another: refused', async () => {
    const third = await createAsa(issuer)
    await give(issuer, mallory, third, 10n)
    const group = locker
      .newGroup()
      .optIn({
        sender: mallory,
        args: { pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(OPT_IN_COST) }), asset: third },
        staticFee: microAlgo(LOCKER_FEES.optIn),
      })
      .lock({
        sender: mallory,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: otherAsset, amount: 10n }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR) }),
          unlockAt: await later(),
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
    await expect(group.send({ populateAppCallResources: true })).rejects.toThrow()
    expect((await locker.send.isOptedIn({ args: { asset: third } })).return).toBe(false)
  })

  it('lock with tokens sent to another receiver: refused', async () => {
    const axfer = algorand.createTransaction.assetTransfer({ sender: mallory, receiver: accomplice, assetId: asset, amount: 1_000n })
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: await later(), axfer })).rejects.toThrow(/tokens must go to the locker/)
  })

  it('lock with tokens from an account other than the caller: refused', async () => {
    const axfer = algorand.createTransaction.assetTransfer({ sender: accomplice, receiver: locker.appAddress, assetId: asset, amount: 1_000n })
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: await later(), axfer })).rejects.toThrow(/tokens must come from the caller/)
  })

  it('lock with a clawback transfer of someone else\'s tokens: refused (the ASA cannot even be opted in)', async () => {
    // mallory issues an ASA with herself as clawback, alice holds some; mallory tries to lock alice's tokens as her own
    const clawAsa = await createAsa(mallory, { clawback: true })
    await give(mallory, alice, clawAsa, 1_000n)
    await expect(lockTokens(algorand, locker, { owner: mallory, asset: clawAsa, amount: 1n, unlockAt: await later(), note: note('claw setup') })).rejects.toThrow(
      /asset has a clawback address: refused/,
    )
    // the clawback transfer into the locker fails on its own: the locker never opted in
    const axfer = algorand.createTransaction.assetTransfer({
      sender: mallory,
      receiver: locker.appAddress,
      assetId: clawAsa,
      amount: 1_000n,
      clawbackTarget: alice,
    })
    await expect(lockRaw(locker, { sender: mallory, asset: clawAsa, unlockAt: await later(), axfer })).rejects.toThrow()
    expect(await holding(alice, clawAsa)).toBe(1_000n)
    // the contract's own 'no clawback transfer' check is covered by the unit tests
  })

  it('an app call that rekeys the caller: refused on lock, withdraw, extend and optIn', async () => {
    const at = await later()
    const rekey = { rekeyTo: accomplice }
    const call = { sender: mallory, staticFee: microAlgo(LOCKER_FEES.lock), populateAppCallResources: true, ...rekey }
    await expect(
      locker.send.lock({
        ...call,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 10n, note: note('rk') }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('rk') }),
          unlockAt: at,
        },
        note: note('rk-lock'),
      }),
    ).rejects.toThrow(/no rekey/)
    const id = await lockTokens(algorand, locker, { owner: mallory, asset, amount: 10n, unlockAt: at, note: note('rk-own') })
    await expect(locker.send.extend({ ...call, args: { id, newUnlockAt: at + 60n }, note: note('rk-ext') })).rejects.toThrow(/no rekey/)
    await expect(locker.send.withdraw({ ...call, staticFee: microAlgo(LOCKER_FEES.withdraw), args: { id }, note: note('rk-wd') })).rejects.toThrow(/no rekey/)
    const fresh = await createAsa(issuer)
    await expect(
      locker.send.optIn({
        ...call,
        staticFee: microAlgo(LOCKER_FEES.optIn),
        args: { pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(OPT_IN_COST), note: note('rk') }), asset: fresh },
        note: note('rk-oi'),
      }),
    ).rejects.toThrow(/no rekey/)
    expect((await acct(mallory)).authAddr).toBeUndefined()
    expect((await getLock(locker, id)).unlockAt).toBe(at)
  })

  it('lock with close-to or rekey on the transfer or the payment: refused', async () => {
    const at = await later()
    const ax = (extra: object) =>
      algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 1_000n, note: note('ax'), ...extra })
    const pay = (extra: object) =>
      algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('pay'), ...extra })
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, axfer: ax({ closeAssetTo: accomplice }) })).rejects.toThrow(/no close/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, axfer: ax({ rekeyTo: accomplice }) })).rejects.toThrow(/no rekey/)
    // a payment close-to in a lock: the caller still holds the ASA it sends, so the protocol already refuses the close
    // (the contract's own check is covered by the unit tests, and on optIn below, where the caller may hold no ASA)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay({ closeRemainderTo: accomplice }) })).rejects.toThrow()
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay({ rekeyTo: accomplice }) })).rejects.toThrow(/no rekey/)
    // nothing happened: mallory still holds her tokens and her account is not rekeyed
    expect((await acct(mallory)).authAddr).toBeUndefined()
  })

  it('lock with a payment too small, too large, to the wrong receiver or from someone else: refused', async () => {
    const at = await later()
    const pay = (amount: bigint, extra: object = {}) =>
      algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(amount), note: note('pay'), ...extra })
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay(LOCK_BOX_MBR - 1n) })).rejects.toThrow(/exactly lockBoxMbr/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay(LOCK_BOX_MBR + 1n) })).rejects.toThrow(/exactly lockBoxMbr/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay(LOCK_BOX_MBR, { receiver: accomplice }) })).rejects.toThrow(/go to the locker/)
    await expect(lockRaw(locker, { sender: mallory, asset, unlockAt: at, pay: pay(LOCK_BOX_MBR, { sender: accomplice }) })).rejects.toThrow(/come from the caller/)
  })

  it('optIn with a wrong payment or a second time: refused', async () => {
    const fresh = await createAsa(issuer)
    const optIn = (amount: bigint, a = fresh) =>
      locker.send.optIn({
        sender: mallory,
        args: { pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(amount), note: note('oi') }), asset: a },
        staticFee: microAlgo(LOCKER_FEES.optIn),
        populateAppCallResources: true,
        note: note('optin'),
      })
    await expect(optIn(OPT_IN_COST - 1n)).rejects.toThrow(/exactly optInCost/)
    await expect(optIn(OPT_IN_COST + 1n)).rejects.toThrow(/exactly optInCost/)
    await expect(optIn(OPT_IN_COST, asset)).rejects.toThrow(/already opted in/)
    // an account with no ASA can close its whole balance in the payment: the contract refuses it
    const empty = await funded(algo(1).microAlgo)
    const closing = (extra: object) =>
      locker.send.optIn({
        sender: empty,
        args: {
          // the payment carries every fee (fee pooling): after a close the account has nothing left to pay the call
          pay: algorand.createTransaction.payment({ sender: empty, receiver: locker.appAddress, amount: microAlgo(OPT_IN_COST), staticFee: microAlgo(3_000), note: note('oi-c'), ...extra }),
          asset: fresh,
        },
        staticFee: microAlgo(0),
        populateAppCallResources: true,
        note: note('optin-c'),
      })
    await expect(closing({ closeRemainderTo: accomplice })).rejects.toThrow(/no close/)
    await expect(closing({ rekeyTo: accomplice })).rejects.toThrow(/no rekey/)
    expect((await acct(empty)).balance.microAlgo).toBe(algo(1).microAlgo)
    expect((await locker.send.isOptedIn({ args: { asset: fresh } })).return).toBe(false)
  })

  it('extra app calls in the group: a lock reads only the two transactions right before it', async () => {
    const at = await later()
    const lockCountBefore = (await locker.state.global.lockCount())!
    const totalBefore = await total(locker, asset)

    // 1. a second bare lock call after a valid lock, trying to count the same transfer again
    const reuse = locker
      .newGroup()
      .lock({
        sender: mallory,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 1_000n }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR) }),
          unlockAt: at,
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
      .addTransaction(await rawLockCall(locker, mallory, at))
    await expect(reuse.send({ populateAppCallResources: true })).rejects.toThrow(/transaction type is axfer/)

    // 2. the same, with a fresh payment in between, so the bare call sees [lock call, payment]
    const reuse2 = locker
      .newGroup()
      .lock({
        sender: mallory,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 1_000n }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR) }),
          unlockAt: at,
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
      .addTransaction(await algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('p2') }))
      .addTransaction(await rawLockCall(locker, mallory, at))
    await expect(reuse2.send({ populateAppCallResources: true })).rejects.toThrow(/transaction type is axfer/)

    // 3. another app call wedged between the transfers and the lock
    const wedge = algorand
      .newGroup()
      .addAssetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 1_000n, note: note('w-ax') })
      .addPayment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('w-pay') })
      .addAppCallMethodCall(await locker.params.version({ sender: mallory, args: [], note: note('w-v') }))
      .addTransaction(await rawLockCall(locker, mallory, at))
    await expect(wedge.send({ populateAppCallResources: true })).rejects.toThrow(/transaction type/)

    // 4. two bare lock calls back to back after one transfer and one payment: the second sees [payment, lock call]
    const steal = algorand
      .newGroup()
      .addAssetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 1_000n, note: note('s-ax') })
      .addPayment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('s-pay') })
      .addTransaction(await rawLockCall(locker, mallory, at))
      .addTransaction(await rawLockCall(locker, mallory, at))
    await expect(steal.send({ populateAppCallResources: true })).rejects.toThrow(/transaction type/)

    expect(await locker.state.global.lockCount()).toBe(lockCountBefore)
    expect(await total(locker, asset)).toBe(totalBefore)

    // 5. several locks in one group, each with its own transfer and payment: allowed, counted once each
    const two = await locker
      .newGroup()
      .lock({
        sender: mallory,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 111n, note: note('b1') }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('b1') }),
          unlockAt: at,
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
      .lock({
        sender: mallory,
        args: {
          axfer: algorand.createTransaction.assetTransfer({ sender: mallory, receiver: locker.appAddress, assetId: asset, amount: 222n, note: note('b2') }),
          pay: algorand.createTransaction.payment({ sender: mallory, receiver: locker.appAddress, amount: microAlgo(LOCK_BOX_MBR), note: note('b2') }),
          unlockAt: at + 1n,
        },
        staticFee: microAlgo(LOCKER_FEES.lock),
      })
      .send({ populateAppCallResources: true })
    expect(two.returns).toEqual([lockCountBefore, lockCountBefore + 1n])
    expect(await total(locker, asset)).toBe(totalBefore + 333n)
    expect((await getLock(locker, lockCountBefore)).amount).toBe(111n)
    expect((await getLock(locker, lockCountBefore + 1n)).amount).toBe(222n)
  })

  it('withdraw at the time, by the owner only, once; double withdraw refused; other locks untouched', async () => {
    const othersBefore = await total(locker, asset)
    await reach(aliceUnlockAt)
    await expect(withdrawLock(locker, { owner: mallory, id: aliceLock, note: note() })).rejects.toThrow(/only the owner/)
    await withdrawLock(locker, { owner: alice, id: aliceLock, note: note() })
    await expect(withdrawLock(locker, { owner: alice, id: aliceLock, note: note() })).rejects.toThrow(/unknown lock/)
    expect(await total(locker, asset)).toBe(othersBefore - 400_000n)
    expect(await holding(locker.appAddress, asset)).toBe(othersBefore - 400_000n)
    expect(await holding(alice, asset)).toBe(1_000_000n)
  })

  it('withdraw an unknown id: refused', async () => {
    await expect(withdrawLock(locker, { owner: alice, id: 9_999n, note: note() })).rejects.toThrow(/unknown lock/)
  })
})

// ------------------------------------------------------------ MBR accounting, many locks

describe('QwoopLocker MBR accounting over many locks, on LocalNet', () => {
  it('holds exactly its account MBR plus each ASA\'s opt-in and total box once all locks are withdrawn', async () => {
    const locker = await deployLocker(algorand, { deployer, note: note('deploy') })
    const issuer = await funded()
    const people = [await funded(), await funded(), await funded()]
    const assets = [await createAsa(issuer), await createAsa(issuer), await createAsa(issuer)]
    for (const p of people) for (const a of assets) await give(issuer, p, a, 10_000_000n)
    const startBalances = await Promise.all(people.map(async (p) => (await acct(p)).balance.microAlgo))

    const unlockAt = (await latest()) + 600n
    const ids: { id: bigint; owner: Signer; asset: bigint; amount: bigint }[] = []
    let fees = people.map(() => 0n)
    let optIns = 0
    for (let i = 0; i < 12; i++) {
      const pi = i % 3
      const asset = assets[i % 2 === 0 ? 0 : 1 + (i % 4 === 1 ? 0 : 1)]
      const first = !(await locker.send.isOptedIn({ args: { asset } })).return
      const amount = BigInt(1_000 * (i + 1))
      const id = await lockTokens(algorand, locker, { owner: people[pi], asset, amount, unlockAt: unlockAt + BigInt(i), note: note('many') })
      expect(id).toBe(BigInt(i))
      ids.push({ id, owner: people[pi], asset, amount })
      fees[pi] += 3_000n + (first ? OPT_IN_COST + 1_000n + LOCKER_FEES.optIn : 0n) + LOCK_BOX_MBR
      if (first) optIns++
      await expectAppAlgo(locker, optIns, ids.length)
    }
    expect(optIns).toBe(3)
    expect(await locker.state.global.openLocks()).toBe(12n)
    for (const a of assets) {
      const sum = ids.filter((x) => x.asset === a).reduce((s, x) => s + x.amount, 0n)
      expect(await holding(locker.appAddress, a)).toBe(sum)
      expect(await total(locker, a)).toBe(sum)
    }

    await reach(unlockAt + 12n)
    // withdraw in a scrambled order; after each, the others are untouched
    const order = [5, 0, 11, 3, 7, 1, 10, 2, 8, 4, 9, 6]
    const open = new Set(ids.map((x) => x.id))
    for (const k of order) {
      const x = ids[k]
      const before = await holding(x.owner, x.asset)
      await withdrawLock(locker, { owner: x.owner, id: x.id, note: note('wd') })
      open.delete(x.id)
      fees[people.indexOf(x.owner)] += LOCKER_FEES.withdraw - LOCK_BOX_MBR
      expect(await holding(x.owner, x.asset)).toBe(before + x.amount)
      for (const y of ids.filter((y) => open.has(y.id))) expect((await getLock(locker, y.id)).amount).toBe(y.amount)
      for (const a of assets) {
        const sum = ids.filter((y) => open.has(y.id) && y.asset === a).reduce((s, y) => s + y.amount, 0n)
        expect(await holding(locker.appAddress, a)).toBe(sum)
        expect(await total(locker, a)).toBe(sum)
      }
      await expectAppAlgo(locker, 3, open.size)
    }
    // every account got back its box MBRs: it spent only fees and the opt-ins it paid
    for (let i = 0; i < 3; i++) {
      expect(startBalances[i] - (await acct(people[i])).balance.microAlgo).toBe(fees[i])
    }
    // exactly 0.1 ALGO + 3 x (0.1 ALGO + the total box) stays, and every token went home
    expect((await appAlgo(locker)).balance).toBe(APP_ACCOUNT_MBR + 3n * OPT_IN_COST)
    for (const a of assets) expect(await holding(locker.appAddress, a)).toBe(0n)
    for (const p of people) for (const a of assets) expect(await holding(p, a)).toBe(10_000_000n)
    fees = []
  })
})

// ------------------------------------------------------------ caveats

describe('QwoopLocker caveats, on LocalNet (as documented in the contract header)', () => {
  let locker: QwoopLockerClient
  let issuer: Signer
  let alice: Signer
  let bob: Signer

  beforeAll(async () => {
    locker = await deployLocker(algorand, { deployer, note: note('deploy') })
    issuer = await funded()
    alice = await funded()
    bob = await funded()
  })

  it('CLAWBACK cleared before the first lock: accepted, and the clawback can never come back', async () => {
    const asa = await createAsa(issuer, { clawback: true })
    await give(issuer, alice, asa, 1_000n)
    const at = (await latest()) + 600n
    await expect(lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 1_000n, unlockAt: at, note: note() })).rejects.toThrow(/clawback address: refused/)
    // the issuer clears the clawback (and keeps the manager): the token can be locked from now on
    await algorand.send.assetConfig({ sender: issuer, assetId: asa, manager: issuer, note: note('clear') })
    expect((await algorand.asset.getById(asa)).clawback).toBeUndefined()
    const id = await lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 1_000n, unlockAt: at, note: note() })
    // the manager cannot set a clawback again: the protocol accepts the reconfiguration but keeps a
    // cleared role cleared, so nobody can ever reach into the lock
    await algorand.send.assetConfig({ sender: issuer, assetId: asa, manager: issuer, clawback: issuer, note: note('re-set') })
    expect((await algorand.asset.getById(asa)).clawback).toBeUndefined()
    await expect(
      algorand.send.assetTransfer({ sender: issuer, receiver: issuer, assetId: asa, amount: 1n, clawbackTarget: locker.appAddress, note: note('claw') }),
    ).rejects.toThrow()
    await reach(at)
    await withdrawLock(locker, { owner: alice, id, note: note() })
    expect(await holding(alice, asa)).toBe(1_000n)
  })

  it('DEFAULT FROZEN: an ASA frozen by default is refused at optIn, with or without a freeze address', async () => {
    for (const freeze of [true, false]) {
      const asa = await createAsa(issuer, { defaultFrozen: true, freeze })
      await expect(
        locker.send.optIn({
          sender: alice,
          args: { pay: algorand.createTransaction.payment({ sender: alice, receiver: locker.appAddress, amount: microAlgo(OPT_IN_COST), note: note('df') }), asset: asa },
          staticFee: microAlgo(LOCKER_FEES.optIn),
          populateAppCallResources: true,
          note: note('df-optin'),
        }),
      ).rejects.toThrow(/frozen by default: refused/)
      expect((await locker.send.isOptedIn({ args: { asset: asa } })).return).toBe(false)
    }
  })

  it('FREEZE: a frozen locker holding blocks withdraw until unfrozen; so does a frozen owner holding', async () => {
    const asa = await createAsa(issuer, { freeze: true })
    await give(issuer, alice, asa, 1_000n)
    const unlockAt = (await latest()) + 600n
    const id = await lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 1_000n, unlockAt, note: note() })
    await reach(unlockAt)

    await algorand.send.assetFreeze({ sender: issuer, assetId: asa, account: locker.appAddress, frozen: true, note: note('fz') })
    await expect(withdrawLock(locker, { owner: alice, id, note: note() })).rejects.toThrow()
    await algorand.send.assetFreeze({ sender: issuer, assetId: asa, account: locker.appAddress, frozen: false, note: note('ufz') })

    await algorand.send.assetFreeze({ sender: issuer, assetId: asa, account: alice, frozen: true, note: note('fz-a') })
    await expect(withdrawLock(locker, { owner: alice, id, note: note() })).rejects.toThrow()
    await algorand.send.assetFreeze({ sender: issuer, assetId: asa, account: alice, frozen: false, note: note('ufz-a') })

    await withdrawLock(locker, { owner: alice, id, note: note() })
    expect(await holding(alice, asa)).toBe(1_000n)
  })

  it('an owner that opted out of the ASA must opt in again to withdraw', async () => {
    const asa = await createAsa(issuer)
    await give(issuer, alice, asa, 1_000n)
    const unlockAt = (await latest()) + 600n
    const id = await lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 1_000n, unlockAt, note: note() })
    await algorand.send.assetOptOut({ sender: alice, assetId: asa, creator: issuer, ensureZeroBalance: true, note: note('out') })
    await reach(unlockAt)
    await expect(withdrawLock(locker, { owner: alice, id, note: note() })).rejects.toThrow()
    await algorand.send.assetOptIn({ sender: alice, assetId: asa, note: note('in') })
    await withdrawLock(locker, { owner: alice, id, note: note() })
    expect(await holding(alice, asa)).toBe(1_000n)
  })

  it('tokens sent by a plain transfer, outside lock, stay in the locker for good (no lock owns them)', async () => {
    const asa = await createAsa(issuer)
    await give(issuer, alice, asa, 1_000n)
    const unlockAt = (await latest()) + 600n
    const id = await lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 600n, unlockAt, note: note() })
    await algorand.send.assetTransfer({ sender: alice, receiver: locker.appAddress, assetId: asa, amount: 400n, note: note('stray') })
    expect(await holding(locker.appAddress, asa)).toBe(1_000n)
    expect(await total(locker, asa)).toBe(600n)
    await reach(unlockAt)
    await withdrawLock(locker, { owner: alice, id, note: note() })
    expect(await holding(alice, asa)).toBe(600n)
    expect(await holding(locker.appAddress, asa)).toBe(400n)
    expect(await total(locker, asa)).toBe(0n)
  })
})

// ------------------------------------------------------------ finding L1: clawback-then-clear theft

/**
 * Security review 16 Dec (review notes of 16 Dec, L1), step by step. Version 1 of the locker
 * (the TEAL of commit d41a902, the code of the testnet app 781582293) lets an issuer with a clawback
 * steal tokens other users lock later; version 2 refuses the ASA at the first step.
 */
describe('QwoopLocker finding L1 (clawback, then clear), on LocalNet', () => {
  const V1_TESTNET_CODE = 'c73631fed4447a872dcb09390f699221c6859ff3eedb80f757bea49e68c0b5ee'
  const fixture = (part: 'approval' | 'clear') => readFileSync(new URL(`./fixtures/QwoopLocker.v1.${part}.teal`, import.meta.url), 'utf8')

  /** Deploys version 1 from its TEAL (same ABI as version 2) and funds its account MBR. */
  async function deployV1(): Promise<QwoopLockerClient> {
    const compiled = await algod.compile(fixture('approval')).do()
    expect(createHash('sha256').update(Buffer.from(compiled.result, 'base64')).digest('hex')).toBe(V1_TESTNET_CODE)
    const r = await algorand.send.appCreate({
      sender: deployer,
      approvalProgram: fixture('approval'),
      clearStateProgram: fixture('clear'),
      schema: { globalInts: 2, globalByteSlices: 0, localInts: 0, localByteSlices: 0 },
      note: note('deploy v1'),
    })
    const v1 = algorand.client.getTypedAppClientById(QwoopLockerClient, { appId: r.appId, defaultSender: deployer })
    await algorand.send.payment({ sender: deployer, receiver: v1.appAddress, amount: microAlgo(APP_ACCOUNT_MBR), note: note('fund v1') })
    expect((await v1.send.version()).return).toBe('qwoop-locker/1')
    return v1
  }

  /** The attack: mallory issues an ASA with a clawback, alice buys some. Returns what mallory ends with. */
  async function attack(locker: QwoopLockerClient) {
    const mallory = await funded()
    const alice = await funded()
    const asa = await createAsa(mallory, { clawback: true })
    await give(mallory, alice, asa, 1_000n)
    const start = await holding(mallory, asa)

    // 1. mallory locks 1,000 of her own tokens, unlocking soon
    const soon = (await latest()) + 300n
    const malloryLock = await lockTokens(algorand, locker, { owner: mallory, asset: asa, amount: 1_000n, unlockAt: soon, note: note('L1 lock') })
    // 2. she claws them straight back out of the locker: her lock stays recorded
    await algorand.send.assetTransfer({ sender: mallory, receiver: mallory, assetId: asa, amount: 1_000n, clawbackTarget: locker.appAddress, note: note('L1 claw') })
    expect(await holding(locker.appAddress, asa)).toBe(0n)
    expect(await total(locker, asa)).toBe(1_000n)
    // 3. she clears the clawback: the token now looks clean to anyone who checks
    await algorand.send.assetConfig({ sender: mallory, assetId: asa, manager: mallory, note: note('L1 clear') })
    expect((await algorand.asset.getById(asa)).clawback).toBeUndefined()
    // 4. alice locks her 1,000 for a year
    const year = (await latest()) + 365n * 86_400n
    const aliceLock = await lockTokens(algorand, locker, { owner: alice, asset: asa, amount: 1_000n, unlockAt: year, note: note('L1 victim') })
    // 5. mallory's lock unlocks; she withdraws it: the tokens that come out are alice's
    await reach(soon)
    await withdrawLock(locker, { owner: mallory, id: malloryLock, note: note('L1 withdraw') })
    return { asa, start, end: await holding(mallory, asa), lockerHolds: await holding(locker.appAddress, asa), aliceLock, aliceRecord: await getLock(locker, aliceLock) }
  }

  it('version 1 (testnet 781582293): the issuer ends with the tokens alice locked, and alice\'s lock is empty', async () => {
    const v1 = await deployV1()
    const r = await attack(v1)
    // mallory has her 1,000 back (clawed) plus alice's 1,000
    expect(r.end - r.start).toBe(1_000n)
    expect(r.lockerHolds).toBe(0n)
    // alice's lock is still recorded, for 1,000 the locker no longer holds: it can never be withdrawn
    expect(r.aliceRecord.amount).toBe(1_000n)
    expect(await total(v1, r.asa)).toBe(1_000n)
  })

  it('version 2: refused at step 1, the optIn of an ASA with a clawback; the attack cannot start', async () => {
    const v2 = await deployLocker(algorand, { deployer, note: note('deploy v2') })
    await expect(attack(v2)).rejects.toThrow(/asset has a clawback address: refused/)
  })

  it('version 2: clearing the clawback first does not help the issuer (no clawback, nothing to claw)', async () => {
    const v2 = await deployLocker(algorand, { deployer, note: note('deploy v2') })
    const mallory = await funded()
    const alice = await funded()
    const asa = await createAsa(mallory, { clawback: true })
    await give(mallory, alice, asa, 1_000n)
    await algorand.send.assetConfig({ sender: mallory, assetId: asa, manager: mallory, note: note('clear first') })
    const soon = (await latest()) + 300n
    const m = await lockTokens(algorand, v2, { owner: mallory, asset: asa, amount: 1_000n, unlockAt: soon, note: note() })
    await expect(
      algorand.send.assetTransfer({ sender: mallory, receiver: mallory, assetId: asa, amount: 1_000n, clawbackTarget: v2.appAddress, note: note('claw') }),
    ).rejects.toThrow()
    const a = await lockTokens(algorand, v2, { owner: alice, asset: asa, amount: 1_000n, unlockAt: (await latest()) + 86_400n, note: note() })
    await reach(soon)
    await withdrawLock(v2, { owner: mallory, id: m, note: note() })
    // mallory got exactly her own 1,000 back; alice's 1,000 are still in the locker, under her lock
    expect(await holding(v2.appAddress, asa)).toBe(1_000n)
    expect(await total(v2, asa)).toBe(1_000n)
    expect((await getLock(v2, a)).amount).toBe(1_000n)
  })
})

// ------------------------------------------------------------ property: random sequences

describe('QwoopLocker random sequences against a model, on LocalNet', () => {
  type Op =
    | { k: 'lock'; who: number; asset: number; amount: bigint; ahead: number }
    | { k: 'withdraw'; who: number; asOwner: boolean; pick: number }
    | { k: 'extend'; who: number; asOwner: boolean; pick: number; more: number }
    | { k: 'time'; dt: number }
  /** 4 times in 5 */
  const mostly = fc.integer({ min: 0, max: 4 }).map((v) => v > 0)
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ k: fc.constant('lock' as const), who: fc.nat(2), asset: fc.nat(2), amount: fc.bigInt(0n, 1_000_000n), ahead: fc.integer({ min: 120, max: 1_500 }) }) },
    // asOwner: most calls come from the lock's owner, the rest from a random account (often refused)
    { weight: 4, arbitrary: fc.record({ k: fc.constant('withdraw' as const), who: fc.nat(2), asOwner: mostly, pick: fc.nat(1_000) }) },
    { weight: 3, arbitrary: fc.record({ k: fc.constant('extend' as const), who: fc.nat(2), asOwner: mostly, pick: fc.nat(1_000), more: fc.integer({ min: -300, max: 900 }) }) },
    { weight: 3, arbitrary: fc.record({ k: fc.constant('time' as const), dt: fc.integer({ min: 0, max: 1_200 }) }) },
  )
  const seeds = process.env.LOCKER_SEED ? [Number(process.env.LOCKER_SEED)] : [Date.now() % 2 ** 31, (Date.now() * 7919) % 2 ** 31]

  for (const seed of seeds) {
    it(`holding == sum of open locks == per-asset total, and ALGO == MBR, after every step (seed ${seed})`, async () => {
      // fast-check 5 samples asynchronously (4 did not): awaited either way
      const ops = (await fc.sample(fc.array(opArb, { minLength: 80, maxLength: 80 }), { seed, numRuns: 1 }))[0]!
      const locker = await deployLocker(algorand, { deployer, note: note(`deploy ${seed}`) })
      const issuer = await funded()
      const people = [await funded(), await funded(), await funded()]
      const assets = [await createAsa(issuer), await createAsa(issuer), await createAsa(issuer, { freeze: true })]
      const START = 100_000_000n
      for (const p of people) for (const a of assets) await give(issuer, p, a, START)

      type L = { who: number; asset: number; amount: bigint; unlockAt: bigint }
      const model = new Map<bigint, L>()
      const wallet = people.map(() => assets.map(() => START))
      const optedIn = new Set<number>()
      let next = 0n
      const counts = { lock: 0, withdraw: 0, extend: 0, refused: 0 }
      /** Seconds of slack around every unlock time: LocalNet may be shared, so its clock may move under us. */
      const MARGIN = 60n

      const check = async () => {
        for (let a = 0; a < assets.length; a++) {
          const sum = [...model.values()].filter((m) => m.asset === a).reduce((s, m) => s + m.amount, 0n)
          const held = optedIn.has(a) ? await holding(locker.appAddress, assets[a]) : 0n
          expect(held).toBe(sum)
          expect(await total(locker, assets[a])).toBe(sum)
        }
        await expectAppAlgo(locker, optedIn.size, model.size)
        expect(await locker.state.global.lockCount()).toBe(next)
        expect(await locker.state.global.openLocks()).toBe(BigInt(model.size))
        for (let p = 0; p < people.length; p++) {
          for (let a = 0; a < assets.length; a++) expect(await holding(people[p], assets[a])).toBe(wallet[p][a])
        }
      }

      for (const o of ops) {
        const now = await latest()
        if (o.k === 'time') {
          if (o.dt > 0) await jump(o.dt)
        } else if (o.k === 'lock') {
          const unlockAt = now + BigInt(o.ahead)
          if (o.amount === 0n) {
            await expect(lockRaw(locker, { sender: people[o.who], asset: assets[o.asset], amount: 0n, unlockAt })).rejects.toThrow()
            counts.refused++
          } else {
            const id = await lockTokens(algorand, locker, { owner: people[o.who], asset: assets[o.asset], amount: o.amount, unlockAt, note: note('p-lock') })
            expect(id).toBe(next)
            model.set(next++, { who: o.who, asset: o.asset, amount: o.amount, unlockAt })
            wallet[o.who][o.asset] -= o.amount
            optedIn.add(o.asset)
            counts.lock++
          }
        } else {
          // pick an open lock most of the time, sometimes a closed or unknown id
          const ids = [...model.keys()]
          const id = ids.length > 0 && o.pick % 5 !== 0 ? ids[o.pick % ids.length] : BigInt(o.pick % (Number(next) + 2))
          const m = model.get(id)
          const who = o.asOwner && m ? m.who : o.who
          if (o.k === 'withdraw') {
            if (m && m.unlockAt > now - MARGIN && m.unlockAt < now + MARGIN) continue // too close to call
            const ok = m !== undefined && m.who === who && now >= m.unlockAt
            const p = withdrawLock(locker, { owner: people[who], id, note: note('p-wd') })
            if (ok) {
              await p
              model.delete(id)
              wallet[who][m!.asset] += m!.amount
              counts.withdraw++
            } else {
              await expect(p).rejects.toThrow(m === undefined ? /unknown lock/ : m.who !== who ? /only the owner/ : /still locked/)
              counts.refused++
            }
          } else {
            const to = (m?.unlockAt ?? now) + BigInt(o.more)
            if (m && to > now - MARGIN && to < now + MARGIN) continue
            const ok = m !== undefined && m.who === who && to > m.unlockAt && to > now
            const p = extendLock(locker, { owner: people[who], id, newUnlockAt: to, note: note('p-ext') })
            if (ok) {
              await p
              m!.unlockAt = to
              counts.extend++
            } else {
              await expect(p).rejects.toThrow()
              counts.refused++
            }
          }
        }
        await check()
      }

      // drain: every open lock comes home, and the locker keeps exactly the account MBR + opt-ins
      const end = [...model.values()].reduce((t, m) => (m.unlockAt > t ? m.unlockAt : t), 0n)
      await reach(end)
      for (const [id, m] of [...model]) {
        await withdrawLock(locker, { owner: people[m.who], id, note: note('drain') })
        model.delete(id)
        wallet[m.who][m.asset] += m.amount
      }
      await check()
      for (let p = 0; p < people.length; p++) for (let a = 0; a < assets.length; a++) expect(wallet[p][a]).toBe(START)
      expect((await appAlgo(locker)).balance).toBe(APP_ACCOUNT_MBR + BigInt(optedIn.size) * OPT_IN_COST)
      console.info(`locker sequence seed ${seed}: ${counts.lock} locks, ${counts.withdraw} withdrawals, ${counts.extend} extensions, ${counts.refused} refused as expected`)
      expect(counts.lock).toBeGreaterThan(0)
    }, 600_000)
  }
})
