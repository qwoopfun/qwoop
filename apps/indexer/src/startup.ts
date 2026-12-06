import { createHash } from 'node:crypto'
import factorySpec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import type algosdk from 'algosdk'

/**
 * What the process checks before its first pass, so a wrong setting stops it loudly instead of
 * indexing the wrong thing in silence: the node is on the expected network, the current factory
 * runs the code this build decodes (an indexer built from an older commit would skip events it
 * does not know, such as CreatorBought), and the Tinyman app exists on that network.
 */
export interface StartupFacts {
  /** QWOOP_GENESIS_HASH (base64), when set. */
  readonly expectedGenesisHash?: string | undefined
  /** The genesis hash the node reports (getTransactionParams). */
  readonly nodeGenesisHash: Uint8Array
  /** The current factory: the last of QWOOP_FACTORY_APP_IDS. */
  readonly factoryAppId: bigint
  /** Its approval program on chain; null when the node has no such app. */
  readonly factoryApproval: Uint8Array | null
  /** The approval program of the factory artifact this build was made from. */
  readonly builtApproval: Uint8Array
  readonly tinymanAppId: bigint
  readonly tinymanExists: boolean
}

export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** The factory's approval program as compiled into this build (the ARC-56 the keeper calls through). */
export const builtFactoryApproval = (): Uint8Array => Buffer.from(factorySpec.byteCode.approval, 'base64')

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/** Everything wrong with the facts, in words; empty when the process may start. */
export function startupProblems(f: StartupFacts): string[] {
  const problems: string[] = []
  const expected = f.expectedGenesisHash?.trim()
  if (expected) {
    const want = Buffer.from(expected, 'base64')
    if (want.length !== 32) problems.push(`QWOOP_GENESIS_HASH (${expected}) is not a base64 32-byte genesis hash`)
    else if (!sameBytes(want, f.nodeGenesisHash)) {
      problems.push(`the node is on another network: genesis hash ${Buffer.from(f.nodeGenesisHash).toString('base64')}, QWOOP_GENESIS_HASH is ${want.toString('base64')}`)
    }
  }
  if (f.factoryApproval === null) problems.push(`the current factory ${f.factoryAppId} does not exist on this node's network`)
  else if (!sameBytes(f.factoryApproval, f.builtApproval)) {
    problems.push(
      `the current factory ${f.factoryAppId} runs other code than this build's artifact (sha256 ${sha256Hex(f.factoryApproval)} on chain, ${sha256Hex(f.builtApproval)} built): deploy the indexer from the commit that built this factory`,
    )
  }
  if (!f.tinymanExists) problems.push(`the Tinyman app ${f.tinymanAppId} (QWOOP_TINYMAN_APP_ID) does not exist on this node's network`)
  return problems
}

const isNotFound = (e: unknown) => {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null
  return Number(o?.response?.status ?? o?.status) === 404
}

/** The app's approval program, or null when the node says there is no such app (any other error is thrown). */
async function approvalOf(algod: algosdk.Algodv2, appId: bigint): Promise<Uint8Array | null> {
  try {
    const app = await algod.getApplicationByID(appId).do()
    return app.params?.approvalProgram ?? null
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

/** Reads the facts from the node: three algod requests, once at start. */
export async function readStartupFacts(
  algod: algosdk.Algodv2,
  o: { expectedGenesisHash?: string | undefined; factoryAppId: bigint; tinymanAppId: bigint; builtApproval?: Uint8Array },
): Promise<StartupFacts> {
  const params = await algod.getTransactionParams().do()
  return {
    expectedGenesisHash: o.expectedGenesisHash,
    nodeGenesisHash: params.genesisHash ?? new Uint8Array(),
    factoryAppId: o.factoryAppId,
    factoryApproval: await approvalOf(algod, o.factoryAppId),
    builtApproval: o.builtApproval ?? builtFactoryApproval(),
    tinymanAppId: o.tinymanAppId,
    tinymanExists: (await approvalOf(algod, o.tinymanAppId)) !== null,
  }
}
