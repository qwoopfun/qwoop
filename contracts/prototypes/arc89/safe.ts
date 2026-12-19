/**
 * LocalNet only: Arc89LaunchSafe against the real ARC-89 registry (deployed from the SDK's app spec).
 *   npx tsx safe.ts
 * Checks creation bounds, exact payments, the hash lock, publish by a stranger, the window edges,
 * abandon (destroy + refund), the ARC-62 getter, and that the factory keeps no stray ALGO or boxes.
 * Writes results/safe-localnet.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { AlgorandClient, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { AsaMetadataRegistry, computeMetadataHash, generated } from '@algorandfoundation/asa-metadata-registry-sdk'
import { Arc89LaunchSafeFactory } from './client/Arc89LaunchSafeClient'

const enc = new TextEncoder()
const IRR_NATIVE_IMMUTABLE = 0b1000_0010
const REV_ARC62 = 0b0000_0010
const ID_SHORT = 0b1000_0000
const MAX_FEE = microAlgo(60_000)
const WINDOW = 4n
const PENDING_BOX_MBR = 2_500n + 400n * (1n + 8n + 8n + 32n)
const LAUNCH_PAYMENT = 100_000n + PENDING_BOX_MBR
// algokit cannot map an error raised while creating an app; algod's own message carries the assert text
const CREATE_ERR = 'Program bytes are required to calculate the ARC56'
const results: Record<string, unknown>[] = []
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x))

const errText = (e: unknown) => {
  const m = String((e as Error)?.message ?? e)
  return (m.match(/ERR:[A-Za-z]+/) ?? m.match(/assert failed[^\n]*/) ?? [m.split('\n')[0]])[0]!.slice(0, 200)
}

async function refused(what: string, f: () => Promise<unknown>, expect: string, alt?: string) {
  try {
    await f()
  } catch (e) {
    const msg = `${String((e as Error).message ?? e)} ${String((e as Error).stack ?? '')} ${String(((e as Error).cause as Error | undefined)?.message ?? '')}`
    if (!msg.includes(expect) && !(alt && msg.includes(alt))) throw new Error(`${what}: refused, but not by "${expect}": ${errText(e)}`)
    console.info(`ok refused: ${what} (${expect})`)
    results.push({ check: what, refused: true, by: msg.includes(expect) ? expect : alt })
    return
  }
  throw new Error(`${what}: NOT refused`)
}

function check(what: string, ok: boolean, detail: Record<string, unknown>) {
  if (!ok) throw new Error(`${what}: ${json(detail)}`)
  console.info(`ok ${what}`)
  results.push({ check: what, ...detail })
}

async function main() {
  const algorand = AlgorandClient.defaultLocalNet()
  if ((await algorand.client.algod.versionsCheck().do()).genesisId !== 'dockernet-v1') throw new Error('LocalNet only')
  const deployer = algorand.account.random().addr
  const stranger = algorand.account.random().addr
  const launcher = algorand.account.random().addr
  for (const a of [deployer, stranger, launcher]) await algorand.account.ensureFundedFromEnvironment(a, algo(20))
  const balance = async (a: { toString(): string }) => (await algorand.account.getInformation(a.toString())).balance.microAlgo

  // the real registry, from the SDK's app spec
  const rf = new generated.AsaMetadataRegistryFactory({ algorand, defaultSender: deployer })
  const { appClient: reg } = await rf.send.create.bare({ deployTimeParams: { TRUSTED_DEPLOYER: deployer.publicKey, ARC90_NETAUTH: enc.encode('net:localnet') } })
  await algorand.send.payment({ sender: deployer, receiver: reg.appAddress, amount: algo(0.1) })
  const registry = new generated.AsaMetadataRegistryClient({ algorand, appId: reg.appId, defaultSender: deployer })
  const params = (await registry.send.arc89GetMetadataRegistryParameters()).return!
  const partialUri = (await registry.send.arc89GetMetadataPartialUri()).return!
  const reader = AsaMetadataRegistry.fromAlgod({ algod: algorand.client.algod, appId: reg.appId, netauth: 'net:localnet' })

  // 0. creation bounds: the window and the registry are template variables, checked at creation
  const factoryWith = (w: bigint, r: bigint) => algorand.client.getTypedAppFactory(Arc89LaunchSafeFactory, { defaultSender: deployer, deployTimeParams: { PUBLISH_WINDOW: w, REGISTRY: r } })
  await refused('create with a zero window', () => factoryWith(0n, reg.appId).send.create.createApplication(), 'window out of bounds', CREATE_ERR)
  await refused('create with a window over the cap', () => factoryWith(1_000_001n, reg.appId).send.create.createApplication(), 'window out of bounds', CREATE_ERR)
  await refused('create with a registry that does not exist', () => factoryWith(WINDOW, 999_999_999n).send.create.createApplication(), 'registry does not exist', CREATE_ERR)
  const { appClient: safe } = await factoryWith(WINDOW, reg.appId).send.create.createApplication()
  await algorand.send.payment({ sender: deployer, receiver: safe.appAddress, amount: algo(0.1) })
  console.info(`registry ${reg.appId}, safe factory ${safe.appId}`)

  const body = (tag: string) =>
    enc.encode(JSON.stringify({ name: `Safe ${tag}`, decimals: 6, description: 'LocalNet test token.', properties: { 'arc-62': { 'application-id': Number(safe.appId) } } }))
  const amOf = (m: Uint8Array) =>
    computeMetadataHash({ metadataIdentifiers: m.length <= params.shortMetadataSize ? ID_SHORT : 0, reversibleFlags: REV_ARC62, irreversibleFlags: IRR_NATIVE_IMMUTABLE, metadata: m, pageSize: params.pageSize })
  const boxMbr = (size: number) => params.flatMbr + params.byteMbr * BigInt(params.keySize + params.headerSize + size)
  const pay = (sender: typeof deployer, amount: bigint) => algorand.createTransaction.payment({ sender, receiver: safe.appAddress, amount: microAlgo(amount) })
  const opts = { coverAppCallInnerTransactionFees: true, maxFee: MAX_FEE, populateAppCallResources: true }
  const launch = (sender: typeof deployer, tag: string, am: Uint8Array, amount = LAUNCH_PAYMENT, payer = sender) =>
    safe.send.launch({ sender, args: { pay: pay(payer, amount), name: `Safe ${tag}`, unitName: `S${tag}`, am }, ...opts })
  const publish = (sender: typeof deployer, asset: bigint, m: Uint8Array, amount = boxMbr(m.length), payer = sender) =>
    safe.send.publish({ sender, args: { pay: pay(payer, amount), asset, metadata: m }, ...opts })
  const abandon = (sender: typeof deployer, asset: bigint) => safe.send.abandon({ sender, args: { asset }, ...opts })
  const tick = async (n: bigint) => {
    for (let i = 0n; i < n; i++) await algorand.send.payment({ sender: deployer, receiver: deployer, amount: microAlgo(0), note: `tick ${i} ${Math.random()}` })
  }

  // 1. launch: hash lock and exact payment
  await refused('launch with a zero am', () => launch(deployer, 'Z', new Uint8Array(32)), 'hash lock required')
  await refused('launch paying 1 microALGO under', () => launch(deployer, 'U', amOf(body('U')), LAUNCH_PAYMENT - 1n), 'pay exactly the ASA and pending box MBR')
  await refused('launch paying 1 microALGO over', () => launch(deployer, 'O', amOf(body('O')), LAUNCH_PAYMENT + 1n), 'pay exactly the ASA and pending box MBR')
  await refused('launch paid by someone else', () => launch(deployer, 'X', amOf(body('X')), LAUNCH_PAYMENT, stranger), 'payer is caller')

  // 2. publish: wrong body, wrong amounts, wrong payer refused; the committed body goes through (by a stranger)
  const m1 = body('1')
  const t1 = (await launch(deployer, '1', amOf(m1))).return!
  const asa1pre = await algorand.asset.getById(t1)
  check('launch sets the URL from the registry', asa1pre.url === `${partialUri}#arc89`, { url: asa1pre.url })
  await refused('publish a body that does not match am', () => publish(stranger, t1, body('1-changed')), 'ERR:asaMetadataHashMismatch')
  await refused('publish paying under the registry quote', () => publish(stranger, t1, m1, boxMbr(m1.length) - 1n), 'pay exactly the registry quote')
  await refused('publish paying over the registry quote', () => publish(stranger, t1, m1, boxMbr(m1.length) + 1n), 'pay exactly the registry quote')
  await refused('publish paid by someone else', () => publish(stranger, t1, m1, boxMbr(m1.length), deployer), 'payer is caller')
  const factoryBefore = await balance(safe.appAddress)
  const strangerBefore = await balance(stranger)
  const r1 = await publish(stranger, t1, m1)
  const asa1 = await algorand.asset.getById(t1)
  const rec1 = await reader.read.getAssetMetadata({ assetId: t1 })
  const fees1 = r1.transactions.reduce((s, t) => s + t.fee, 0n)
  const ok1 = {
    asset: t1,
    manager: asa1.manager ?? 'zero',
    reserveIsFactory: asa1.reserve === safe.appAddress.toString(),
    bodyMatches: Buffer.from(rec1.body.rawBytes).equals(Buffer.from(m1)),
    isImmutable: rec1.header.isImmutable,
    hashMatches: rec1.hashMatches({ asaAm: amOf(m1) }),
    arc62AppId: rec1.arc62AppId,
    fees: fees1,
    factoryDelta: (await balance(safe.appAddress)) - factoryBefore,
    strangerDelta: (await balance(stranger)) - strangerBefore,
  }
  check(
    'publish the committed body (by a stranger)',
    ok1.manager === 'zero' && ok1.bodyMatches && ok1.isImmutable && ok1.hashMatches && ok1.reserveIsFactory &&
      ok1.factoryDelta === -PENDING_BOX_MBR && ok1.strangerDelta === -boxMbr(m1.length) - fees1 + PENDING_BOX_MBR,
    ok1,
  )
  await refused('publish the same token twice', () => publish(stranger, t1, m1), 'not pending')

  // 3. the window: closed for publish after the deadline, open for abandon; abandon destroys and refunds
  const m2 = body('2')
  const t2 = (await launch(launcher, '2', amOf(m2))).return!
  await refused('abandon inside the window', () => abandon(stranger, t2), 'publish window still open')
  await tick(WINDOW + 1n)
  await refused('publish after the window', () => publish(stranger, t2, m2), 'publish window closed')
  const launcherBefore = await balance(launcher)
  const factoryBefore2 = await balance(safe.appAddress)
  await abandon(stranger, t2)
  let destroyed = false
  try {
    await algorand.asset.getById(t2)
  } catch {
    destroyed = true
  }
  check('abandon after the window (by a stranger): ASA destroyed, launcher refunded', destroyed && (await balance(launcher)) - launcherBefore === LAUNCH_PAYMENT, {
    asset: t2,
    destroyed,
    launcherDelta: (await balance(launcher)) - launcherBefore,
    factoryDelta: (await balance(safe.appAddress)) - factoryBefore2,
  })
  await refused('publish after abandon', () => publish(stranger, t2, m2), 'not pending')
  await refused('abandon twice', () => abandon(stranger, t2), 'not pending')

  // 4. ARC-62 getter: works for its own tokens, refuses others
  const supply = (await safe.send.arc62GetCirculatingSupply({ args: { assetId: t1 } })).return
  check('arc62_get_circulating_supply', supply === 0n, { asset: t1, value: supply })
  const foreign = (await algorand.send.assetCreate({ sender: deployer, total: 1n, assetName: 'Foreign' })).assetId
  await refused('arc62 getter on a foreign ASA', () => safe.send.arc62GetCirculatingSupply({ args: { assetId: foreign } }), 'not a token of this factory')

  // 5. nothing left behind: no pending boxes, factory at its minimum balance plus the 0.1 ALGO top-up
  const info = await algorand.account.getInformation(safe.appAddress)
  const boxes = await algorand.app.getBoxNames(safe.appId)
  check('no stray boxes or ALGO in the factory', boxes.length === 0 && info.balance.microAlgo === info.minBalance.microAlgo, {
    boxes: boxes.length,
    balance: info.balance.microAlgo,
    minBalance: info.minBalance.microAlgo,
  })

  mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
  writeFileSync(new URL('./results/safe-localnet.json', import.meta.url), JSON.stringify({ ranAt: new Date().toISOString(), registry: reg.appId, factory: safe.appId, window: WINDOW, results }, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
  console.info(`all checks passed (${results.length}); results/safe-localnet.json`)
}

main().catch((e) => {
  console.error(errText(e), '\n', e)
  process.exit(1)
})
