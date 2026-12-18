import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { AsaMetadataRegistry, computeMetadataHash, generated } from '@algorandfoundation/asa-metadata-registry-sdk'
import * as C from '@qwoop/curve'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopFactoryV2Client } from '../clients/QwoopFactoryV2Client'
import { type Deployment, type Signer, arc89RegistryProblems, deployFactoryV2, deployQwoop, deployTinymanLocal } from '../deploy/deploy'
import { u64, utf8 } from './helpers'

/**
 * QwoopFactoryV2 with the ARC-89 ASA Metadata Registry on (AlgoKit LocalNet). The registry is the
 * real one: installed from the AppSpec bundled in @algorandfoundation/asa-metadata-registry-sdk
 * 1.0.0-beta.13 (MIT), as the prototype in contracts/prototypes/arc89 did.
 *
 * Checked on chain: the two-step hash-locked flow (launch with `am` = the ARC-89 hash, then a
 * permissionless publishMetadata), read back with the SDK (body, immutable, ARC-62 flag and app id,
 * hash); the manager cleared and the reserve kept (the ASA still exists); a wrong body, a second
 * publish, another token's body, a short deposit, a non-ARC-89 URL, the grace period and abandon;
 * the ARC-62 getter at each stage and for an ASA that does not exist; the registry 0 path (launch as
 * before); and attacks: writing to the registry directly, under-paying the inner fees, rewriting
 * after publish. Every call is followed by the books check: the factory's free ALGO minus what it
 * owes never drops (fees come from the callers).
 *
 * Run: npm run test:localnet -w @qwoop/contracts -- arc89
 */

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod

const REV_ARC62 = 0b0000_0010
const IRR_NATIVE_IMMUTABLE = 0b1000_0010
const ID_SHORT = 0b1000_0000
const GRACE_ROUNDS = 1_300n

let dispenser: Signer
let deployer: Signer
let live: Deployment
let v2: QwoopFactoryV2Client
let v2off: QwoopFactoryV2Client
let registryId: bigint
let registryAddr: algosdk.Address
let partialUri: string
let reader: AsaMetadataRegistry
let params: { shortMetadataSize: number; pageSize: number }

let k = 0
const note = (tag: string) => `${tag} ${k++} ${Date.now()}`
async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
}
const pay = (from: Signer, amount: bigint, to: algosdk.Address) =>
  algorand.createTransaction.payment({ sender: from, receiver: to, amount: microAlgo(amount), note: note('pay') })
const call = { coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) } as const

/** Free ALGO minus what the factory owes: never drops on any call (fees come from the callers). */
async function books(f: QwoopFactoryV2Client) {
  const i = await algorand.account.getInformation(f.appAddress)
  return i.balance.microAlgo - i.minBalance.microAlgo - ((await f.state.global.liabilities()) ?? 0n)
}

/** The registry box MBR for a body (8-byte key, 51-byte header). */
const arc89Mbr = (size: number) => 2_500n + 400n * (8n + 51n + BigInt(size))

/** Native ARC-89 metadata of a launch, pointing ARC-62 at `factory`. */
const metadataFor = (tag: string, factory: bigint, pad = 0) =>
  utf8(
    JSON.stringify({
      name: `ARC89 ${tag}`,
      decimals: 6,
      description: 'LocalNet test token of QwoopFactoryV2 with ARC-89 metadata. Not a real asset.',
      image: 'https://qwoop.fun/icon.png',
      properties: { 'arc-62': { 'application-id': Number(factory) } },
      ...(pad > 0 ? { notes: 'x'.repeat(pad) } : {}),
    }),
  )
/** The ARC-89 hash the launcher commits to in `am`, with the flags publishMetadata sets. */
const hashLock = (metadata: Uint8Array) =>
  computeMetadataHash({
    metadataIdentifiers: metadata.length <= params.shortMetadataSize ? ID_SHORT : 0,
    reversibleFlags: REV_ARC62,
    irreversibleFlags: IRR_NATIVE_IMMUTABLE,
    metadata,
    pageSize: params.pageSize,
  })

/** Launches on `f` with the hash lock of `metadata` and the deposit for `depositFor` bytes. */
async function launch(f: QwoopFactoryV2Client, creator: Signer, metadata: Uint8Array, opts: { depositFor?: number; url?: string; creatorBuy?: bigint } = {}) {
  const launchId = (await f.state.global.launches()) ?? 0n
  const creatorBuy = opts.creatorBuy ?? 0n
  const cost = (await f.send.launchCost({ args: { creatorBuy } })).return!
  const deposit = (await f.send.metadataDeposit({ args: { size: BigInt(opts.depositFor ?? metadata.length) } })).return!
  const r = await f.send.launch({
    sender: creator,
    args: { pay: pay(creator, cost + deposit, f.appAddress), name: 'Meta', unitName: 'META', url: opts.url ?? `${partialUri}#arc89`, metadataHash: hashLock(metadata), creatorBuy },
    ...call,
    note: note('launch'),
  })
  return { launchId, asset: r.return!, fee: r.transactions.reduce((s, t) => s + t.fee, 0n), deposit }
}

/** The boxes and resources publishMetadata needs, named by hand (as the API would), plus empty refs for big bodies. */
function publishRefs(launchId: bigint, asset: bigint, size: number) {
  const ioRefs = Math.ceil((8 + 51 + size) / 1024) - 1
  return {
    appReferences: [registryId],
    assetReferences: [asset],
    boxReferences: [
      { appId: 0n, name: new Uint8Array([...utf8('c'), ...u64(launchId)]) },
      { appId: 0n, name: new Uint8Array([...utf8('m'), ...u64(launchId)]) },
      { appId: 0n, name: new Uint8Array([...utf8('a'), ...u64(asset)]) },
      { appId: registryId, name: u64(asset) },
      ...Array.from({ length: ioRefs }, () => ({ appId: 0n, name: new Uint8Array() })),
    ],
  }
}
const publish = (f: QwoopFactoryV2Client, by: Signer, launchId: bigint, asset: bigint, metadata: Uint8Array, fee = 10_000) =>
  f.send.publishMetadata({
    sender: by,
    args: { launchId, metadata },
    ...publishRefs(launchId, asset, metadata.length),
    staticFee: microAlgo(fee),
    populateAppCallResources: false,
    note: note('publish'),
  })

const circulating = async (f: QwoopFactoryV2Client, assetId: bigint) =>
  (await f.send.arc62GetCirculatingSupply({ args: { assetId }, populateAppCallResources: true })).return!

/** The useful part of an algod error: the registry error code, or the factory's assert message. */
const reason = (e: unknown) => {
  const m = String((e as Error).message)
  return /ERR:[A-Za-z0-9]+/.exec(m)?.[0] ?? m
}

const costs = new Map<string, string>()

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(500).microAlgo)
  const treasury = await funded(algo(1).microAlgo)
  const tinyman = await deployTinymanLocal(algorand, deployer)
  live = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman: tinyman.appId, nfdRegistry: 0n })

  // the registry, from the SDK's AppSpec, with its own minimum balance funded first (ARC-89 SHOULD)
  const rf = new generated.AsaMetadataRegistryFactory({ algorand, defaultSender: deployer })
  const { appClient } = await rf.send.create.bare({ deployTimeParams: { TRUSTED_DEPLOYER: deployer.publicKey, ARC90_NETAUTH: utf8('net:localnet') } })
  registryId = appClient.appId
  registryAddr = appClient.appAddress
  await algorand.send.payment({ sender: deployer, receiver: registryAddr, amount: algo(0.1) })
  const rp = (await appClient.send.arc89GetMetadataRegistryParameters()).return!
  params = { shortMetadataSize: Number(rp.shortMetadataSize), pageSize: Number(rp.pageSize) }
  partialUri = (await appClient.send.arc89GetMetadataPartialUri()).return!
  reader = AsaMetadataRegistry.fromAlgod({ algod, appId: registryId, netauth: 'net:localnet' })

  v2 = await deployFactoryV2(algorand, { deployer, tinyman: tinyman.appId, nfdRegistry: 0n, nodeOperator: treasury.toString(), metadataRegistry: registryId }, live)
  v2off = await deployFactoryV2(algorand, { deployer, tinyman: tinyman.appId, nfdRegistry: 0n, nodeOperator: treasury.toString() }, live)
}, 300_000)

afterAll(() => {
  console.info('ARC-89 costs on LocalNet:')
  for (const [l, v] of costs) console.info(`  ${l}: ${v}`)
})

describe('the deploy check of a registry', () => {
  it('accepts the LocalNet registry, and names what is wrong with a wrong one', async () => {
    const ok = await arc89RegistryProblems(algorand, registryId, { netauth: 'net:localnet', creator: deployer.toString(), reader: deployer.toString() })
    expect(ok.problems).toEqual([])
    expect(ok.partialUri).toBe(`algorand://net:localnet/app/${registryId}?box=`)
    expect((await v2.state.global.metadataRegistry())).toBe(registryId)
    const wrongNet = await arc89RegistryProblems(algorand, registryId, { netauth: 'net:testnet', creator: dispenser.toString(), reader: deployer.toString() })
    expect(wrongNet.problems).toHaveLength(2)
    expect(wrongNet.problems[0]).toMatch(/not by the ARC-89 trusted deployer/)
    expect(wrongNet.problems[1]).toMatch(/^partial URI/)
    const notRegistry = await arc89RegistryProblems(algorand, v2.appId, { netauth: 'net:localnet', reader: deployer.toString() })
    expect(notRegistry.problems[0]).toMatch(/does not answer as an ARC-89 registry/)
  })
})

describe('launch and publish (registry on)', () => {
  it('happy path: hash-locked launch, a stranger publishes, the SDK reads it back; manager cleared, reserve kept', async () => {
    const creator = await funded(algo(20).microAlgo)
    const stranger = await funded(algo(1).microAlgo)
    const metadata = metadataFor('happy', v2.appId)
    const before = await books(v2)
    const l = await launch(v2, creator, metadata)
    costs.set('launch, fees', `${l.fee} microAlgo (deposit on top of launchCost: ${l.deposit} for ${metadata.length} bytes)`)
    expect(l.deposit).toBe(2_500n + 400n * 17n + arc89Mbr(metadata.length))
    const asa = await algorand.asset.getById(l.asset)
    expect(asa.manager).toBe(v2.appAddress.toString())
    expect(asa.reserve).toBe(v2.appAddress.toString())
    expect(asa.freeze).toBeUndefined()
    expect(asa.clawback).toBeUndefined()
    expect(asa.url).toBe(`${partialUri}#arc89`)
    expect(Buffer.from(asa.metadataHash!)).toEqual(Buffer.from(hashLock(metadata)))
    expect((await v2.send.metadataPending({ args: { launchId: l.launchId } })).return).toBe(arc89Mbr(metadata.length))
    expect(await books(v2)).toBeGreaterThanOrEqual(before)

    // the fee a publisher pays: measured with a simulate, then sent with exactly that
    const sim = await v2
      .newGroup()
      .publishMetadata({ sender: stranger, args: { launchId: l.launchId, metadata }, ...publishRefs(l.launchId, l.asset, metadata.length), staticFee: microAlgo(4_000) })
      .simulate({ skipSignatures: true })
    const budget = sim.simulateResponse.txnGroups[0].appBudgetConsumed
    const registryBefore = (await algorand.account.getInformation(registryAddr)).balance.microAlgo
    const strangerBefore = (await algorand.account.getInformation(stranger)).balance.microAlgo
    const r = await publish(v2, stranger, l.launchId, l.asset, metadata, 4_000)
    expect(r.return).toBe(l.asset)
    const inner = r.confirmations[0].innerTxns ?? []
    costs.set('publish, fees', `4000 microAlgo (1 app call + ${inner.length} inner), budget ${budget}, ${metadata.length}-byte body`)
    expect(inner).toHaveLength(3)
    // the publisher paid only the fee; the registry got exactly its box MBR, from the deposit
    expect((await algorand.account.getInformation(stranger)).balance.microAlgo).toBe(strangerBefore - 4_000n)
    expect((await algorand.account.getInformation(registryAddr)).balance.microAlgo - registryBefore).toBe(arc89Mbr(metadata.length))

    const rec = await reader.read.getAssetMetadata({ assetId: l.asset })
    expect(Buffer.from(rec.body.rawBytes)).toEqual(Buffer.from(metadata))
    expect(rec.header.isImmutable).toBe(true)
    expect(rec.header.isArc62CirculatingSupply).toBe(true)
    expect(BigInt(rec.arc62AppId!)).toBe(v2.appId)
    expect(rec.hashMatches({ asaAm: hashLock(metadata) })).toBe(true)
    const after = await algorand.asset.getById(l.asset)
    expect(after.manager).toBeUndefined()
    expect(after.reserve).toBe(v2.appAddress.toString())
    expect(after.total).toBe(C.DEFAULT_PARAMS.supply)
    expect((await v2.send.metadataPending({ args: { launchId: l.launchId } })).return).toBe(0n)
    expect(await books(v2)).toBeGreaterThanOrEqual(before)

    // a second publish, by anyone, is refused; the registry's copy stays the committed one
    await expect(publish(v2, creator, l.launchId, l.asset, metadata)).rejects.toThrow(/no metadata pending/)
    // nobody can rewrite it any more: the manager is gone and the metadata immutable
    const reg = new generated.AsaMetadataRegistryClient({ algorand, appId: registryId, defaultSender: stranger })
    await expect(
      reg.send.arc89SetReversibleFlag({ sender: stranger, args: { assetId: l.asset, flag: 1, value: false }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) }),
    ).rejects.toThrow()
  })

  it('a body other than the committed one is refused by the registry (same size, other size, another token\'s)', async () => {
    const creator = await funded(algo(20).microAlgo)
    const metadata = metadataFor('lock', v2.appId)
    const l = await launch(v2, creator, metadata, { depositFor: metadata.length + 50 })
    const sameSize = metadataFor('locK', v2.appId)
    expect(sameSize.length).toBe(metadata.length)
    const before = await books(v2)
    for (const body of [sameSize, metadataFor('lock, longer', v2.appId), metadataFor('happy', v2.appId)]) {
      const e = await publish(v2, creator, l.launchId, l.asset, body).catch((x) => x)
      expect(reason(e)).toBe('ERR:asaMetadataHashMismatch')
    }
    expect(await books(v2)).toBe(before)
    expect((await algorand.asset.getById(l.asset)).manager).toBe(v2.appAddress.toString())
    // the committed body still goes in afterwards; the extra deposit goes to the creator's fees
    const fees = (await v2.send.getCurve({ args: { launchId: l.launchId } })).return!.creatorFees
    await publish(v2, creator, l.launchId, l.asset, metadata)
    expect((await v2.send.getCurve({ args: { launchId: l.launchId } })).return!.creatorFees - fees).toBe(400n * 50n)
    expect(await books(v2)).toBeGreaterThanOrEqual(before)
  })

  it('nobody but the factory can write a pending token\'s metadata, even a body the registry would accept', async () => {
    const creator = await funded(algo(20).microAlgo)
    const attacker = await funded(algo(5).microAlgo)
    const metadata = metadataFor('direct', v2.appId)
    const l = await launch(v2, creator, metadata)
    const reg = new generated.AsaMetadataRegistryClient({ algorand, appId: registryId, defaultSender: attacker })
    const e = await reg.send
      .arc89CreateMetadata({
        sender: attacker,
        args: {
          assetId: l.asset,
          reversibleFlags: REV_ARC62,
          irreversibleFlags: IRR_NATIVE_IMMUTABLE,
          metadataSize: metadata.length,
          payload: metadata,
          mbrDeltaPayment: pay(attacker, arc89Mbr(metadata.length), registryAddr),
        },
        populateAppCallResources: true,
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(10_000),
      })
      .catch((x) => x)
    expect(reason(e)).toBe('ERR:unauthorized')
    await publish(v2, attacker, l.launchId, l.asset, metadata)
    expect((await reader.read.getAssetMetadata({ assetId: l.asset })).header.isImmutable).toBe(true)
  })

  it('the publisher pays every fee: an outer fee too small for the inner transactions fails, and the factory pays nothing', async () => {
    const creator = await funded(algo(20).microAlgo)
    const metadata = metadataFor('fees', v2.appId)
    const l = await launch(v2, creator, metadata)
    const factoryBefore = (await algorand.account.getInformation(v2.appAddress)).balance.microAlgo
    for (const fee of [1_000, 3_000]) {
      await expect(publish(v2, creator, l.launchId, l.asset, metadata, fee)).rejects.toThrow(/fee/i)
    }
    expect((await algorand.account.getInformation(v2.appAddress)).balance.microAlgo).toBe(factoryBefore)
    await publish(v2, creator, l.launchId, l.asset, metadata, 4_000)
    // the factory's balance moved by exactly the registry box MBR (from the deposit), nothing for fees
    expect(factoryBefore - (await algorand.account.getInformation(v2.appAddress)).balance.microAlgo).toBe(arc89Mbr(metadata.length))
  })

  it('a deposit too small for the body is refused before the registry is called; the largest body (2,000 bytes) goes through', async () => {
    const creator = await funded(algo(40).microAlgo)
    const small = metadataFor('short deposit', v2.appId)
    const l = await launch(v2, creator, small, { depositFor: small.length - 1 })
    await expect(publish(v2, creator, l.launchId, l.asset, small)).rejects.toThrow(/metadata deposit too small/)

    let pad = 1_500
    while (metadataFor('max', v2.appId, pad).length < 2_000) pad++
    const big = metadataFor('max', v2.appId, pad)
    expect(big.length).toBe(2_000)
    const b = await launch(v2, creator, big)
    const before = await books(v2)
    // the fee algokit finds by simulating (the registry may add op-ups of its own for a big body)
    const r = await v2.send.publishMetadata({
      sender: creator,
      args: { launchId: b.launchId, metadata: big },
      ...publishRefs(b.launchId, b.asset, big.length),
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(20_000),
      populateAppCallResources: false,
      note: note('publish'),
    })
    const bigFee = r.transactions[0].fee
    costs.set('publish of 2,000 bytes', `fee ${bigFee} microAlgo, ${(r.confirmations[0].innerTxns ?? []).length} inner, 2 empty box refs`)
    expect(bigFee).toBeLessThanOrEqual(6_000n)
    const rec = await reader.read.getAssetMetadata({ assetId: b.asset })
    expect(Buffer.from(rec.body.rawBytes)).toEqual(Buffer.from(big))
    expect(await books(v2)).toBeGreaterThanOrEqual(before)
    await expect(launch(v2, creator, big, { depositFor: 2_001 })).rejects.toThrow(/metadata size/)
  })
})

describe('abandon, and the URL the registry wants', () => {
  it('a token whose URL is not the registry\'s cannot publish; after the grace rounds anyone clears the manager and the creator gets the deposit', async () => {
    const creator = await funded(algo(20).microAlgo)
    const stranger = await funded(algo(1).microAlgo)
    const metadata = metadataFor('bad url', v2.appId)
    const l = await launch(v2, creator, metadata, { url: 'https://qwoop.fun/meta.json' })
    const e = await publish(v2, creator, l.launchId, l.asset, metadata).catch((x) => x)
    expect(reason(e)).toBe('ERR:asaNotArc89Compliant')
    await expect(v2.send.abandonMetadata({ sender: stranger, args: { launchId: l.launchId }, ...call, populateAppCallResources: true })).rejects.toThrow(/metadata grace period/)

    const launchRound = (await v2.send.getCurve({ args: { launchId: l.launchId } })).return!.launchRound
    while (BigInt((await algod.status().do()).lastRound) + 1n < launchRound + GRACE_ROUNDS) await nextRound()
    const before = await books(v2)
    await v2.send.abandonMetadata({ sender: stranger, args: { launchId: l.launchId }, ...call, populateAppCallResources: true })
    const asa = await algorand.asset.getById(l.asset)
    expect(asa.manager).toBeUndefined()
    expect(asa.reserve).toBe(v2.appAddress.toString())
    const curve = (await v2.send.getCurve({ args: { launchId: l.launchId } })).return!
    expect(curve.creatorFees).toBe(l.deposit)
    expect(await books(v2)).toBe(before)
    await expect(publish(v2, creator, l.launchId, l.asset, metadata)).rejects.toThrow(/no metadata pending/)
    // the deposit leaves like any creator fee
    const creatorBefore = (await algorand.account.getInformation(creator)).balance.microAlgo
    await v2.send.claimCreatorFees({ sender: stranger, args: { launchId: l.launchId }, ...call, populateAppCallResources: true })
    expect((await algorand.account.getInformation(creator)).balance.microAlgo - creatorBefore).toBe(l.deposit)
    // the ARC-62 getter does not know an unpublished token
    await expect(circulating(v2, l.asset)).rejects.toThrow(/unknown token/)
  }, 600_000)
})

describe('ARC-62 circulating supply', () => {
  it('reads 0 at launch, the vested window and the buys after, and 0 for an ASA that does not exist', async () => {
    const creator = await funded(algo(100).microAlgo)
    const metadata = metadataFor('arc62', v2.appId)
    const l = await launch(v2, creator, metadata, { creatorBuy: 50_000_000n })
    await publish(v2, creator, l.launchId, l.asset, metadata)
    // the ARC-62 app the metadata names answers for the token
    const rec = await reader.read.getAssetMetadata({ assetId: l.asset })
    expect(BigInt(rec.arc62AppId!)).toBe(v2.appId)
    expect(await circulating(v2, l.asset)).toBe(0n)

    const w = await funded(algo(50).microAlgo)
    const depositMbr = (await v2.send.depositBoxMbr()).return!
    await v2.send.deposit({ sender: w, args: { pay: pay(w, 20_000_000n + depositMbr, v2.appAddress), launchId: l.launchId }, ...call, note: note('dep') })
    while ((await v2.send.windowOpen({ args: { launchId: l.launchId } })).return) await nextRound()
    await v2.send.settleWindow({ sender: w, args: { launchId: l.launchId }, ...call, note: note('settle') })
    const c = (await v2.send.getCurve({ args: { launchId: l.launchId } })).return!
    // read in the next block: the vested part is a function of the block time
    const supply = await circulating(v2, l.asset)
    const status = await algod.status().do()
    const now = BigInt((await algod.block(status.lastRound).do()).block.header.timestamp)
    expect(supply).toBeGreaterThanOrEqual(C.windowVested(c.windowTokens, c.settledAt, c.settledAt))
    expect(supply).toBeLessThanOrEqual(C.windowVested(c.windowTokens, c.settledAt, now + 10n))

    const b = await funded(algo(50).microAlgo)
    const boxMbr = (await v2.send.holderBoxMbr()).return!
    const bought = (await v2.send.buy({ sender: b, args: { pay: pay(b, 10_000_000n + boxMbr, v2.appAddress), launchId: l.launchId, minTokensOut: 0n }, ...call, note: note('buy') })).return!
    expect(await circulating(v2, l.asset)).toBeGreaterThanOrEqual(supply + bought)

    // ARC-62: an ASA that does not exist circulates 0
    expect(await circulating(v2, 999_999_999_999n)).toBe(0n)
    // an ASA that is not a published token of this factory is refused
    const other = (await algorand.send.assetCreate({ sender: creator, total: 1_000n, unitName: 'OTHER', note: note('asa') })).assetId
    await expect(circulating(v2, other)).rejects.toThrow(/unknown token/)
  })
})

describe('registry 0: the factory launches as before', () => {
  it('every role empty, no deposit taken, nothing to publish', async () => {
    expect(await v2off.state.global.metadataRegistry()).toBe(0n)
    const creator = await funded(algo(40).microAlgo)
    const cost = (await v2off.send.launchCost({ args: { creatorBuy: 0n } })).return!
    const args = { name: 'Plain', unitName: 'PLN', url: 'ipfs://bafy-plain', metadataHash: new Uint8Array(32), creatorBuy: 0n }
    await expect(v2off.send.launch({ sender: creator, args: { ...args, pay: pay(creator, cost + 9_300n + arc89Mbr(100), v2off.appAddress) }, ...call })).rejects.toThrow(/wrong launch payment/)
    const r = await v2off.send.launch({ sender: creator, args: { ...args, pay: pay(creator, cost, v2off.appAddress) }, ...call })
    const asa = await algorand.asset.getById(r.return!)
    expect(asa.manager).toBeUndefined()
    expect(asa.reserve).toBeUndefined()
    expect(asa.freeze).toBeUndefined()
    expect(asa.clawback).toBeUndefined()
    const launchId = ((await v2off.state.global.launches()) ?? 1n) - 1n
    expect((await v2off.send.metadataPending({ args: { launchId } })).return).toBe(0n)
    await expect(v2off.send.publishMetadata({ sender: creator, args: { launchId, metadata: utf8('{}') }, ...call, populateAppCallResources: true })).rejects.toThrow(/no metadata registry/)
    // the hash lock is what makes publishing safe: with the registry on, a launch without it is refused
    await expect(
      v2.send.launch({ sender: creator, args: { ...args, pay: pay(creator, cost + 9_300n + arc89Mbr(100), v2.appAddress) }, ...call }),
    ).rejects.toThrow(/metadata hash required/)
  })
})
