/**
 * LocalNet only: the two checks added after the 18 Dec 2026 review must refuse.
 *   npx tsx negative.ts
 * 1. create with a payment under the ASA MBR; 2. launch paying less than the ASA MBR + the box MBR it
 * asks the factory to spend; 3. clearAllRoles from an account that is not the factory's creator.
 */
import { AlgorandClient, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { Arc89LaunchProtoFactory } from './client/Arc89LaunchProtoClient'

const ZERO32 = new Uint8Array(32)

async function refused(what: string, f: () => Promise<unknown>, expect: string) {
  try {
    await f()
  } catch (e) {
    const msg = String((e as Error).message ?? e)
    if (!msg.includes(expect)) throw new Error(`${what}: refused, but not by "${expect}": ${msg.slice(0, 300)}`)
    console.info(`ok refused: ${what} (${expect})`)
    return
  }
  throw new Error(`${what}: NOT refused`)
}

async function main() {
  const algorand = AlgorandClient.defaultLocalNet()
  if ((await algorand.client.algod.versionsCheck().do()).genesisId !== 'dockernet-v1') throw new Error('LocalNet only')
  const deployer = algorand.account.random().addr
  const stranger = algorand.account.random().addr
  await algorand.account.ensureFundedFromEnvironment(deployer, algo(10))
  await algorand.account.ensureFundedFromEnvironment(stranger, algo(10))

  const created = await algorand.client.getTypedAppFactory(Arc89LaunchProtoFactory, { defaultSender: deployer }).send.create.bare()
  const proto = created.appClient
  // a cushion on the factory, as a real one would have: the checks must hold even when it could pay
  await algorand.send.payment({ sender: deployer, receiver: proto.appAddress, amount: algo(2) })
  const pay = (sender: typeof deployer, amount: bigint) => algorand.createTransaction.payment({ sender, receiver: proto.appAddress, amount: microAlgo(amount) })
  const url = new TextEncoder().encode('https://qwoop.fun')

  await refused(
    'create paying 0.099 ALGO',
    () => proto.send.create({ sender: stranger, args: { pay: pay(stranger, 99_999n), name: 'NEG', unitName: 'NEG', url, am: ZERO32 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) }),
    'pay the ASA MBR',
  )
  await refused(
    'launch asking the factory for a 1 ALGO box MBR, paying 0.1 ALGO',
    () =>
      proto.send.launch({
        sender: stranger,
        args: { pay: pay(stranger, 100_000n), registry: 1n, name: 'NEG', unitName: 'NEG', url, am: ZERO32, metadata: new Uint8Array(10), mbr: 1_000_000n, separateLock: false },
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(20_000),
      }),
    'pay the ASA and registry box MBR',
  )
  const token = await proto.send.create({ args: { pay: pay(deployer, 100_000n), name: 'NEG', unitName: 'NEG', url, am: ZERO32 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
  await refused(
    'clearAllRoles by a stranger',
    () => proto.send.clearAllRoles({ sender: stranger, args: { asset: token.return! }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000), populateAppCallResources: true }),
    'test hook: creator only',
  )
  console.info('negative checks: all refused as expected')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
