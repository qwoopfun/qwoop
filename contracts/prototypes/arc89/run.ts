/**
 * ARC-89 + ARC-62 launch prototype: LocalNet or TestNet, never mainnet.
 *
 *   npx tsx run.ts localnet
 *   node --env-file=<testnet env file with DEPLOYER_MNEMONIC> --import tsx run.ts testnet
 *
 * TestNet runs against the ASA Metadata Registry singleton (app 778764613). LocalNet deploys the
 * registry from the AppSpec bundled in @algorandfoundation/asa-metadata-registry-sdk.
 * The mnemonic is only read from the environment and never printed; only addresses and txids are.
 * Results go to results/<network>.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { AlgorandClient, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import {
  AsaMetadataRegistry,
  computeMetadataHash,
  generated,
  TESTNET_ASA_METADATA_REGISTRY_APP_ID,
} from '@algorandfoundation/asa-metadata-registry-sdk'
import algosdk from 'algosdk'
import { Arc89LaunchProtoFactory, type Arc89LaunchProtoClient } from './client/Arc89LaunchProtoClient'

const NET = process.argv[2]
if (NET !== 'localnet' && NET !== 'testnet') throw new Error('usage: run.ts localnet | testnet')
/** --factory=<app id>: reuse a prototype factory; --publish=<asset id>:<tag>: only publish a pending flow-B token. */
const flag = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1]
const FACTORY = flag('factory')
const PUBLISH = flag('publish')
const GENESIS = NET === 'testnet' ? 'testnet-v1.0' : 'dockernet-v1'

const algorand =
  NET === 'testnet'
    ? AlgorandClient.fromConfig({ algodConfig: { server: 'https://testnet-api.4160.nodely.dev', token: '' } })
    : AlgorandClient.defaultLocalNet()

const ZERO32 = new Uint8Array(32)
const enc = new TextEncoder()
const IRR_NATIVE_IMMUTABLE = 0b1000_0010
const REV_ARC62 = 0b0000_0010
const ID_SHORT = 0b1000_0000
const MAX_FEE = microAlgo(60_000)

type Row = Record<string, unknown>
const RESULTS = new URL(`./results/${NET}.json`, import.meta.url)
// a resumed run (--factory) adds to the results of the run it resumes
const results: Row[] = FACTORY && existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, 'utf8')) : []
const loraTx = (id: string) => (NET === 'testnet' ? `https://lora.algokit.io/testnet/transaction/${id}` : id)
const loraAsset = (id: bigint) => (NET === 'testnet' ? `https://lora.algokit.io/testnet/asset/${id}` : String(id))

/** The useful part of an algod error: the registry error code, or the first line. */
const errText = (e: unknown) => {
  const msg = String((e as Error).message)
  return (/ERR:[A-Za-z0-9]+|invalid Box reference[^.]*|unavailable Box[^.]*/.exec(msg)?.[0] ?? msg.split('\n')[0]!).slice(0, 300)
}

/** Count the inner transactions of a confirmed transaction, at every depth. */
const countInner = (c: algosdk.modelsv2.PendingTransactionResponse | undefined): number =>
  (c?.innerTxns ?? []).reduce((n, i) => n + 1 + countInner(i), 0)

async function main() {
  const genesis = (await algorand.client.algod.versionsCheck().do()).genesisId
  if (genesis !== GENESIS) throw new Error(`expected ${GENESIS}, the node says ${genesis}`)

  // --- accounts -------------------------------------------------------------------------------
  let deployer: algosdk.Address
  if (NET === 'testnet') {
    const m = process.env.DEPLOYER_MNEMONIC
    if (!m) throw new Error('DEPLOYER_MNEMONIC missing: pass the rehearsal env file with --env-file')
    deployer = algorand.account.fromMnemonic(m).addr
  } else {
    deployer = algorand.account.random().addr
    await algorand.account.ensureFundedFromEnvironment(deployer, algo(50))
  }
  const info = await algorand.account.getInformation(deployer)
  const balance = info.balance
  console.info(`network ${NET}, deployer ${deployer} (${balance.algo} ALGO, spendable ${balance.microAlgo - info.minBalance.microAlgo} microALGO)`)

  // --- the registry ---------------------------------------------------------------------------
  let registryId: bigint
  if (NET === 'testnet') {
    registryId = BigInt(TESTNET_ASA_METADATA_REGISTRY_APP_ID)
  } else {
    const rf = new generated.AsaMetadataRegistryFactory({ algorand, defaultSender: deployer })
    const { appClient } = await rf.send.create.bare({
      deployTimeParams: { TRUSTED_DEPLOYER: deployer.publicKey, ARC90_NETAUTH: enc.encode('net:localnet') },
    })
    registryId = appClient.appId
    // the registry account's own minimum balance, before any metadata (ARC-89: SHOULD be provided first)
    await algorand.send.payment({ sender: deployer, receiver: appClient.appAddress, amount: algo(0.1) })
  }
  const registryClient = new generated.AsaMetadataRegistryClient({ algorand, appId: registryId, defaultSender: deployer })
  const registryAddr = algosdk.getApplicationAddress(registryId)
  const params = (await registryClient.send.arc89GetMetadataRegistryParameters()).return!
  const partialUri = (await registryClient.send.arc89GetMetadataPartialUri()).return!
  const revisionBefore = (await algorand.app.getGlobalState(registryId)).revision?.value
  console.info(`registry ${registryId}, partial URI ${partialUri}, revision counter ${revisionBefore}`)
  console.info(`registry params ${JSON.stringify(params, (_, v) => (typeof v === 'bigint' ? Number(v) : v))}`)
  const reader = AsaMetadataRegistry.fromAlgod({
    algod: algorand.client.algod,
    appId: registryId,
    netauth: NET === 'testnet' ? 'net:testnet' : 'net:localnet',
  })

  // --- the prototype factory ------------------------------------------------------------------
  const pf = algorand.client.getTypedAppFactory(Arc89LaunchProtoFactory, { defaultSender: deployer })
  let proto: Arc89LaunchProtoClient
  if (FACTORY) {
    proto = pf.getAppClientById({ appId: BigInt(FACTORY) })
  } else {
    const created = await pf.send.create.bare()
    proto = created.appClient
    await algorand.send.payment({ sender: deployer, receiver: proto.appAddress, amount: algo(0.1) })
    const txid = created.result.txIds[0]!
    console.info(`prototype factory ${proto.appId} (${loraTx(txid)})`)
    results.push({ step: 'factory', appId: proto.appId, txid, lora: loraTx(txid) })
  }

  const url = enc.encode(`${partialUri}#arc89`)
  const metadataFor = (tag: string, padTo = 0) =>
    enc.encode(
      JSON.stringify({
        name: `Qwoop ARC-89 prototype ${tag}`,
        decimals: 6,
        description: 'Test token from an immutable launch factory prototype (ARC-89 metadata, ARC-62 supply). Not a real asset.',
        image: 'https://qwoop.fun/icon.png',
        properties: { 'arc-62': { 'application-id': Number(proto.appId) } },
        // filler to measure larger bodies (several 1007-byte pages)
        ...(padTo ? { notes: 'x'.repeat(Math.max(0, padTo - 300)) } : {}),
      }),
    )
  const boxMbr = (size: number) => params.flatMbr + params.byteMbr * BigInt(params.keySize + params.headerSize + size)
  const hashLock = (metadata: Uint8Array) =>
    computeMetadataHash({
      metadataIdentifiers: metadata.length <= params.shortMetadataSize ? ID_SHORT : 0,
      reversibleFlags: REV_ARC62,
      irreversibleFlags: IRR_NATIVE_IMMUTABLE,
      metadata,
      pageSize: params.pageSize,
    })
  const payTo = (receiver: algosdk.Address, amount: bigint) =>
    algorand.createTransaction.payment({ sender: deployer, receiver, amount: microAlgo(amount) })

  /** Budget, inner calls and unnamed resources of one group, from a simulate with no signatures. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function measure(group: { simulate: (o: { allowUnnamedResources: boolean; skipSignatures: boolean }) => Promise<any> }) {
    let sim
    try {
      sim = await group.simulate({ allowUnnamedResources: true, skipSignatures: true })
    } catch (e) {
      return { failure: errText(e) }
    }
    const g = sim.simulateResponse.txnGroups[0]!
    return {
      appBudgetConsumed: g.appBudgetConsumed,
      appBudgetAdded: g.appBudgetAdded,
      failure: g.failureMessage,
      unnamedBoxes: g.unnamedResourcesAccessed?.boxes?.map((b: { app: bigint; name: Uint8Array }) => `${b.app}:${Buffer.from(b.name).toString('hex')}`),
      innerTxns: countInner(sim.simulateResponse.txnGroups[0].txnResults.at(-1)?.txnResult),
      createdAsset: sim.returns.at(-1) as bigint | undefined,
    }
  }

  async function verify(assetId: bigint, metadata: Uint8Array, am: Uint8Array) {
    const asa = await algorand.asset.getById(assetId)
    const rec = await reader.read.getAssetMetadata({ assetId })
    const supply = (await proto.send.arc62GetCirculatingSupply({ args: { assetId } })).return
    const immutableOnChain = (await registryClient.send.arc89IsMetadataImmutable({ args: { assetId } })).return
    return {
      manager: asa.manager ?? 'zero',
      reserve: asa.reserve,
      url: asa.url,
      bodyMatches: Buffer.from(rec.body.rawBytes).equals(Buffer.from(metadata)),
      isImmutable: rec.header.isImmutable,
      immutableOnChain,
      isArc62: rec.header.isArc62CirculatingSupply,
      arc62AppId: rec.arc62AppId,
      hashMatches: rec.hashMatches({ asaAm: am.some((b) => b) ? am : null }),
      revision: rec.header.revision,
      circulatingSupply: supply,
    }
  }

  // --- flow A: one app call -------------------------------------------------------------------
  async function launchAtomic(tag: string, opts: { separateLock: boolean; hashLock: boolean; shiftIds?: number; padWindow?: number; padTo?: number }) {
    const metadata = metadataFor(tag, opts.padTo)
    const mbr = boxMbr(metadata.length)
    const am = opts.hashLock ? hashLock(metadata) : ZERO32
    const args = { registry: registryId, name: `ARC89 ${tag}`, unitName: `A89${tag}`, url, am, metadata, mbr, separateLock: opts.separateLock }
    // box writes are metered at 1 KiB of I/O per box reference in the group: a body over ~960 bytes
    // needs empty references on top of the registry box itself
    const quotaRefs = Math.ceil((params.keySize + params.headerSize + metadata.length) / 1024) - 1
    const quota = Array.from({ length: quotaRefs }, () => ({ appId: 0n, name: new Uint8Array() }))
    const build = () =>
      proto.newGroup().launch({ args: { ...args, pay: payTo(proto.appAddress, 100_000n + mbr) }, boxReferences: quota, staticFee: MAX_FEE })
    const m = await measure(build())
    const row: Row = { step: `A-${tag}`, flow: 'A, one app call', separateLock: opts.separateLock, hashLock: opts.hashLock, metadataBytes: metadata.length, boxMbr: mbr, extraQuotaRefs: quotaRefs, ...m }
    if ('failure' in m && m.failure) {
      results.push({ ...row, ok: false, error: 'not sent: the simulation failed' })
      console.info(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
      return
    }

    // the box reference has to name the ASA id before it exists: take the id the simulation saw
    const guess = m.createdAsset as bigint
    // app arguments over 2,048 bytes pay 0.1 microALGO a byte (consensus v42); the body crosses two
    // calls here (the factory call and its inner registry call), so it pays twice
    const argSurcharge = metadata.length + 64 > 2048 ? BigInt(Math.ceil(0.1 * 2 * (metadata.length + 64 - 2048))) + 2n : 0n
    row.argSurcharge = argSurcharge
    const boxes = (ids: bigint[]) => ids.map((id) => ({ appId: registryId, name: algosdk.encodeUint64(id) }))
    // LocalNet: other transactions land between the simulation and the send, as they would on mainnet
    for (let i = 0; i < (opts.shiftIds ?? 0); i++) {
      await algorand.send.payment({ sender: deployer, receiver: deployer, amount: microAlgo(0), note: `shift ${i} ${Date.now()}` })
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let g: any = proto.newGroup().launch({
        args: { ...args, pay: payTo(proto.appAddress, 100_000n + mbr) },
        appReferences: [registryId],
        boxReferences: [...boxes([guess]), ...quota],
        staticFee: microAlgo(1_000n * BigInt(1 + (m.innerTxns as number)) + argSurcharge),
      })
      // with padWindow, empty calls carry 7 box references each for the next ids after the guess
      for (let p = 0; p < (opts.padWindow ?? 0); p++) {
        const ids = Array.from({ length: 7 }, (_, k) => guess + 1n + BigInt(p * 7 + k))
        g = g.pad({ args: {}, appReferences: [registryId], boxReferences: boxes(ids), note: `pad ${p}` })
      }
      const r = await g.send({ populateAppCallResources: false })
      const assetId = r.returns[0] as bigint
      const launchTx: algosdk.Transaction = r.transactions[1]!
      Object.assign(row, {
        ok: true,
        assetId,
        guessedRight: assetId === guess,
        topLevelTxns: r.transactions.length,
        feesPaid: (r.transactions as algosdk.Transaction[]).reduce((s, t) => s + t.fee, 0n),
        innerTxnsConfirmed: countInner(r.confirmations[1]),
        txid: launchTx.txID(),
        lora: loraTx(launchTx.txID()),
        asset: loraAsset(assetId),
        verify: await verify(assetId, metadata, am),
      })
    } catch (e) {
      Object.assign(row, { ok: false, error: errText(e) })
    }
    results.push(row)
    console.info(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  }

  // --- flow B: create with the hash lock, then publish ----------------------------------------
  async function launchTwoStep(tag: string, opts: { tamper?: boolean } = {}) {
    const metadata = metadataFor(tag)
    const mbr = boxMbr(metadata.length)
    const am = hashLock(metadata)
    const row: Row = { step: `B-${tag}`, flow: 'B, create then publish (hash lock)', metadataBytes: metadata.length, boxMbr: mbr }
    const c = await proto.send.create({
      args: { pay: payTo(proto.appAddress, 100_000n), name: `ARC89 ${tag}`, unitName: `B89${tag}`, url, am },
      coverAppCallInnerTransactionFees: true,
      maxFee: MAX_FEE,
    })
    const assetId = c.return!
    const body = opts.tamper ? metadataFor(`${tag}-changed`) : metadata
    const pub = () => proto.newGroup().publish({ args: { pay: payTo(proto.appAddress, boxMbr(body.length)), registry: registryId, asset: assetId, metadata: body }, staticFee: MAX_FEE })
    const m = await measure(pub())
    Object.assign(row, { assetId, createTxid: c.txIds[0], createLora: loraTx(c.txIds[0]!), createFee: c.transactions[0]!.fee + c.transactions[1]!.fee, publish: m })
    try {
      const r = await proto.send.publish({
        args: { pay: payTo(proto.appAddress, boxMbr(body.length)), registry: registryId, asset: assetId, metadata: body },
        coverAppCallInnerTransactionFees: true,
        maxFee: MAX_FEE,
        populateAppCallResources: true,
      })
      Object.assign(row, {
        ok: true,
        publishTxid: r.txIds[1],
        publishLora: loraTx(r.txIds[1]!),
        publishFee: r.transactions.reduce((s, t) => s + t.fee, 0n),
        topLevelTxns: r.transactions.length,
        innerTxnsConfirmed: countInner(r.confirmations[1]),
        asset: loraAsset(assetId),
        verify: await verify(assetId, metadata, am),
      })
    } catch (e) {
      Object.assign(row, { ok: false, error: errText(e) })
    }
    results.push(row)
    console.info(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  }

  /** Flow B, step 2 alone, for a token created earlier: anyone holding the committed body can do it. */
  async function publishPending(assetId: bigint, tag: string) {
    const metadata = metadataFor(tag)
    const am = hashLock(metadata)
    const asa = await algorand.asset.getById(assetId)
    if (!asa.metadataHash || !Buffer.from(asa.metadataHash).equals(Buffer.from(am))) throw new Error('this body does not match the token am')
    const row: Row = { step: `B-${tag}-publish`, flow: 'B, publish of a token created in an earlier run', assetId, metadataBytes: metadata.length, boxMbr: boxMbr(metadata.length) }
    try {
      const r = await proto.send.publish({
        args: { pay: payTo(proto.appAddress, boxMbr(metadata.length)), registry: registryId, asset: assetId, metadata },
        // a fixed fee (itself + 3 inner): the deployer has too little left for a fee-covering simulation
        staticFee: microAlgo(4_000),
        populateAppCallResources: true,
      })
      Object.assign(row, {
        ok: true,
        publishTxid: r.txIds[1],
        publishLora: loraTx(r.txIds[1]!),
        publishFee: r.transactions.reduce((s, t) => s + t.fee, 0n),
        innerTxnsConfirmed: countInner(r.confirmations[1]),
        asset: loraAsset(assetId),
        verify: await verify(assetId, metadata, am),
      })
    } catch (e) {
      Object.assign(row, { ok: false, error: errText(e) })
    }
    results.push(row)
    console.info(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  }

  // --- the trap: every role cleared at once (LocalNet only) -----------------------------------
  async function clearAllRolesTrap() {
    const c = await proto.send.create({
      args: { pay: payTo(proto.appAddress, 100_000n), name: 'ARC89 trap', unitName: 'TRAP', url, am: ZERO32 },
      coverAppCallInnerTransactionFees: true,
      maxFee: MAX_FEE,
    })
    const assetId = c.return!
    await proto.send.clearAllRoles({ args: { asset: assetId }, coverAppCallInnerTransactionFees: true, maxFee: MAX_FEE, populateAppCallResources: true })
    let exists = true
    try {
      await algorand.asset.getById(assetId)
    } catch {
      exists = false
    }
    const row = { step: 'trap', what: 'acfg with manager, reserve, freeze and clawback all empty', assetId, assetStillExists: exists }
    results.push(row)
    console.info(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  }

  if (PUBLISH) {
    const [assetId, tag] = PUBLISH.split(':')
    await publishPending(BigInt(assetId!), tag!)
  } else {
    await launchAtomic('1', { separateLock: false, hashLock: false })
    await launchAtomic('2', { separateLock: true, hashLock: false })
    await launchAtomic('3', { separateLock: false, hashLock: true })
    await launchTwoStep('4')
  }
  if (NET === 'localnet' && !PUBLISH) {
    await launchTwoStep('5', { tamper: true })
    await launchAtomic('6', { separateLock: false, hashLock: false, shiftIds: 3 })
    await launchAtomic('7', { separateLock: false, hashLock: false, shiftIds: 3, padWindow: 2 })
    await clearAllRolesTrap()
    // larger bodies: 4 pages (short metadata, under 4096 bytes) and the 4094-byte single-call maximum
    await launchAtomic('8', { separateLock: false, hashLock: false, padTo: 3000 })
    await launchAtomic('9', { separateLock: false, hashLock: false, padTo: 4094 })
  }

  const revisionAfter = (await algorand.app.getGlobalState(registryId)).revision?.value
  const spent = balance.microAlgo - (await algorand.account.getInformation(deployer)).balance.microAlgo
  results.push({ step: 'totals', registryRevisionBefore: revisionBefore, registryRevisionAfter: revisionAfter, deployerSpentMicroAlgo: spent })
  mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
  writeFileSync(RESULTS, JSON.stringify(results, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n')
  console.info(`done: results/${NET}.json, deployer spent ${spent} microALGO`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
