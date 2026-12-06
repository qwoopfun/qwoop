import { createHash } from 'node:crypto'
import type algosdk from 'algosdk'

/** The genesis hash of Algorand mainnet (mainnet-v1.0), base64. */
export const MAINNET_GENESIS_HASH = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest()

/**
 * Whether an app's approval program on chain is exactly the one in a build's ARC-56 artifact
 * (byteCode.approval, base64). Factory versions can share an ABI and selectors while one argument
 * means something else, so the code itself is compared, not the interface.
 */
export function sameProgram(onChain: Uint8Array, artifactApprovalBase64: string): boolean {
  return sha256(onChain).equals(sha256(Buffer.from(artifactApprovalBase64, 'base64')))
}

const isNotFound = (e: unknown) => {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null
  return Number(o?.response?.status ?? o?.status) === 404
}

/** Retry options: how many attempts in all, and the wait before the next one (attempt counts from 1). */
export interface RetryOptions {
  attempts?: number
  sleep?: (ms: number) => Promise<void>
}

/**
 * `f()`, tried again with a growing pause when it fails with anything but a 404: a rate limit, a
 * timeout or a 5xx from the node during a redeploy must not turn into a crash loop. A 404 and the
 * last failure are thrown as they are.
 */
export async function withRetry<T>(f: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const attempts = o.attempts ?? 5
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let k = 1; ; k++) {
    try {
      return await f()
    } catch (e) {
      if (isNotFound(e) || k >= attempts) throw e
      await sleep(Math.min(1_000 * 2 ** (k - 1), 8_000))
    }
  }
}

/**
 * What the API checks before it serves anything, so a service left pointing at the wrong network
 * or built from another branch than the deployed factory stops at once instead of starting quietly:
 *   - the node's genesis hash is the expected one (QWOOP_GENESIS_HASH, when set, base64 of 32 bytes;
 *     spaces around it are ignored, as in the indexer);
 *   - the current factory (the last one; older ones are not checked) runs this build's approval program;
 *   - the Tinyman app exists on this node.
 * Only a 404 means an app is missing; any other node error is retried, then thrown as it is.
 * Throws with the reason.
 */
export async function startupChecks(
  algod: Pick<algosdk.Algodv2, 'getApplicationByID'>,
  o: { genesisHash: string; expectedGenesisHash?: string | undefined; factoryAppId: bigint; artifactApprovalBase64: string; tinymanAppId: bigint; retry?: RetryOptions },
): Promise<void> {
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
  const approval = (await app(o.factoryAppId, 'factory')).params?.approvalProgram
  if (approval === undefined || !sameProgram(approval, o.artifactApprovalBase64)) throw new Error(`factory ${o.factoryAppId} runs other code than this build's artifact`)
  await app(o.tinymanAppId, 'Tinyman app')
}
