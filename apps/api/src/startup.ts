import { type AppReader, type RetryOptions, checkAppApproval, withRetry } from '@qwoop/market'
import type algosdk from 'algosdk'
import { isNotFound } from './algod.js'
import { FACTORY_KINDS, type FactoryKind, type FactoryVersion, factoryKindOf, sha256Hex } from './factories.js'

// shared with the indexer (@qwoop/market): the mainnet genesis hash, the code check, retried node reads at start
export { MAINNET_GENESIS_HASH, type RetryOptions, sameProgram, withRetry } from '@qwoop/market'

/**
 * Before serving: an app id set for one of this build's contracts (the locker, the orders app, the
 * second rewards app) must run that contract's code. A wrong id would have the API build groups that
 * pay another app and read its lookalike state. `what` names it in the reason, as
 * `locker 123 (QWOOP_LOCKER_APP_ID)`; `artifact` is the contract's name. Throws with the reason.
 */
export async function appStartupCheck(algod: AppReader, appId: bigint, approvalBase64: string, what: string, artifact: string, retry: RetryOptions = {}): Promise<void> {
  let ok: boolean
  try {
    ok = await checkAppApproval(algod, appId, approvalBase64, retry)
  } catch (e) {
    throw new Error(`${what} could not be read from the node: ${(e as Error).message}`)
  }
  if (!ok) throw new Error(`${what} runs other code than this build's ${artifact} artifact`)
}

/**
 * What the API checks before it serves anything, so a service left pointing at the wrong network
 * or built from another branch than the deployed factories stops at once instead of starting quietly:
 *   - the node's genesis hash is the expected one (QWOOP_GENESIS_HASH, when set, base64 of 32 bytes;
 *     spaces around it are ignored, as in the indexer);
 *   - every configured factory exists and runs the approval program of a factory version this build
 *     knows (src/factories.ts): that is how each factory's version is found, never from a setting;
 *   - the Tinyman app exists on this node.
 * Only a 404 means an app is missing; any other node error is retried, then thrown as it is.
 * Returns the version of each factory; throws with the reason.
 */
export async function startupChecks(
  algod: Pick<algosdk.Algodv2, 'getApplicationByID'>,
  o: { genesisHash: string; expectedGenesisHash?: string | undefined; factoryAppIds: readonly bigint[]; tinymanAppId: bigint; retry?: RetryOptions; known?: readonly FactoryKind[] },
): Promise<Map<bigint, FactoryVersion>> {
  const expected = o.expectedGenesisHash?.trim()
  if (expected) {
    const want = Buffer.from(expected, 'base64')
    if (want.length !== 32) {
      throw new Error(`QWOOP_GENESIS_HASH ${JSON.stringify(expected)} is not the base64 of a 32-byte genesis hash`)
    }
    if (!Buffer.from(o.genesisHash, 'base64').equals(want)) {
      throw new Error(`the node is on genesis ${JSON.stringify(o.genesisHash)}, not QWOOP_GENESIS_HASH ${JSON.stringify(expected)}: check ALGOD_SERVER`)
    }
  }
  const app = async (id: bigint, what: string) => {
    try {
      return await withRetry(() => algod.getApplicationByID(id).do(), o.retry)
    } catch (e) {
      if (isNotFound(e)) throw new Error(`${what} ${id} was not found on this node: ${(e as Error).message}`)
      throw new Error(`${what} ${id} could not be read from the node (ALGOD_SERVER): ${(e as Error).message}`)
    }
  }
  if (o.factoryAppIds.length === 0) throw new Error('no factory configured')
  const versions = new Map<bigint, FactoryVersion>()
  for (const id of o.factoryAppIds) {
    const approval = (await app(id, 'factory')).params?.approvalProgram
    const kind = approval === undefined ? null : factoryKindOf(approval, o.known)
    if (kind === null) {
      throw new Error(`factory ${id} runs other code than this build's artifacts${approval !== undefined ? ` (sha256 ${sha256Hex(approval)} on chain; known versions: ${(o.known ?? FACTORY_KINDS).map((k) => k.version).join(', ')})` : ''}: deploy the API from a commit that knows this factory`)
    }
    versions.set(id, kind.version)
  }
  await app(o.tinymanAppId, 'Tinyman app')
  return versions
}
