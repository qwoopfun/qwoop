import { createHash } from 'node:crypto'
import { type AppReader, type RetryOptions, checkAppApproval, isNotFound, withRetry } from '@qwoop/market'
import type algosdk from 'algosdk'
import { FACTORY_KINDS, type FactoryVersion } from './factories.js'

/**
 * What the process checks before its first pass, so a wrong setting stops it loudly instead of
 * indexing the wrong thing in silence: the node is on the expected network, every configured
 * factory runs the code of a factory version this build knows (an indexer built from an older
 * commit would skip events it does not know, such as CreatorBought, and call a newer factory
 * through the wrong ARC-56), and the Tinyman app exists on that network. Matching the code is also
 * how each factory's version is found (factoryVersions): it is never configured.
 */
export interface StartupFacts {
  /** QWOOP_GENESIS_HASH (base64), when set. */
  readonly expectedGenesisHash?: string | undefined
  /** The genesis hash the node reports (getTransactionParams). */
  readonly nodeGenesisHash: Uint8Array
  /** Every configured factory (QWOOP_FACTORY_APP_IDS, oldest first) and its approval program on chain; null when the node has no such app. */
  readonly factories: readonly { readonly appId: bigint; readonly approval: Uint8Array | null }[]
  /** The approval program of each factory version this build knows (src/factories.ts). */
  readonly known: readonly { readonly version: FactoryVersion; readonly approval: Uint8Array }[]
  readonly tinymanAppId: bigint
  readonly tinymanExists: boolean
}

export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** The approval programs of the factory versions compiled into this build (the ARC-56s the keeper calls through). */
export const builtFactoryApprovals = (): { version: FactoryVersion; approval: Uint8Array }[] => FACTORY_KINDS.map((k) => ({ version: k.version, approval: k.approval }))

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/** The version of each configured factory whose code this build knows (the others are startup problems). */
export function factoryVersions(f: Pick<StartupFacts, 'factories' | 'known'>): Map<bigint, FactoryVersion> {
  const m = new Map<bigint, FactoryVersion>()
  for (const x of f.factories) {
    const k = x.approval === null ? undefined : f.known.find((b) => sameBytes(b.approval, x.approval!))
    if (k !== undefined) m.set(x.appId, k.version)
  }
  return m
}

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
  if (f.factories.length === 0) problems.push('no factory configured (QWOOP_FACTORY_APP_IDS)')
  const versions = factoryVersions(f)
  for (const x of f.factories) {
    if (x.approval === null) problems.push(`the factory ${x.appId} does not exist on this node's network`)
    else if (!versions.has(x.appId)) {
      problems.push(
        `the factory ${x.appId} runs other code than this build's artifacts (sha256 ${sha256Hex(x.approval)} on chain; built: ${f.known.map((k) => `${k.version} ${sha256Hex(k.approval)}`).join(', ')}): deploy the indexer from a commit that knows this factory`,
      )
    }
  }
  if (!f.tinymanExists) problems.push(`the Tinyman app ${f.tinymanAppId} (QWOOP_TINYMAN_APP_ID) does not exist on this node's network`)
  return problems
}

/** The app's approval program, or null when the node says there is no such app (any other error is retried with `retry`, then thrown). */
async function approvalOf(algod: Pick<algosdk.Algodv2, 'getApplicationByID'>, appId: bigint, retry?: RetryOptions): Promise<Uint8Array | null> {
  try {
    const app = await (retry !== undefined ? withRetry(() => algod.getApplicationByID(appId).do(), retry) : algod.getApplicationByID(appId).do())
    return app.params?.approvalProgram ?? null
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

/**
 * Reads the facts from the node: two algod requests plus one per factory, once at start. With `retry`
 * each read is tried again on anything but a 404 (withRetry), so a rate limit or a 5xx from the node
 * during a redeploy does not stop the process.
 */
export async function readStartupFacts(
  algod: Pick<algosdk.Algodv2, 'getTransactionParams' | 'getApplicationByID'>,
  o: { expectedGenesisHash?: string | undefined; factoryAppIds: readonly bigint[]; tinymanAppId: bigint; known?: StartupFacts['known']; retry?: RetryOptions },
): Promise<StartupFacts> {
  const params = await (o.retry !== undefined ? withRetry(() => algod.getTransactionParams().do(), o.retry) : algod.getTransactionParams().do())
  const factories: { appId: bigint; approval: Uint8Array | null }[] = []
  for (const appId of o.factoryAppIds) factories.push({ appId, approval: await approvalOf(algod, appId, o.retry) })
  return {
    expectedGenesisHash: o.expectedGenesisHash,
    nodeGenesisHash: params.genesisHash ?? new Uint8Array(),
    factories,
    known: o.known ?? builtFactoryApprovals(),
    tinymanAppId: o.tinymanAppId,
    tinymanExists: (await approvalOf(algod, o.tinymanAppId, o.retry)) !== null,
  }
}

/**
 * What is wrong with an app id set for one of this build's contracts (the locker, the second buyback,
 * the second rewards app, the orders app), in words; null when the app runs that contract's code (its
 * ARC-56 byteCode.approval). Any app can log what looks like that contract's events or answer its
 * readonly methods, and the keepers pay fees to what they call: they must never act on a lookalike.
 * `what` names it in the reason, as `locker 123 (QWOOP_LOCKER_APP_ID)`; `artifact` is the contract's
 * name. Not retried here (the start wraps it in withRetry); a node error other than a 404 is thrown.
 */
export async function appProblem(algod: AppReader, appId: bigint, approvalBase64: string, what: string, artifact: string): Promise<string | null> {
  try {
    if (await checkAppApproval(algod, appId, approvalBase64)) return null
  } catch (e) {
    if (isNotFound(e)) return `the ${what} does not exist on this node's network`
    throw e
  }
  return `the ${what} runs other code than this build's ${artifact} artifact`
}
