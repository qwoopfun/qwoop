/**
 * Tinyman v2, as far as Qwoop needs it: the pool logicsig of an (asset, ALGO) pair, which the
 * factory recomputes on chain (`tinymanPoolAddress`), and what bootstrapping that pool costs.
 * The template was checked against the real USDC/ALGO pool on mainnet (contracts/integration).
 */

export const POOL_TEMPLATE = '06801800000000000000000000000000000000000000000000000081005b3500340031181244311981011244810143'

/** Tinyman's MIN_POOL_BALANCE_ASA_ALGO_PAIR, plus the 0.1 ALGO the bootstrap moves to the Tinyman app. */
export const POOL_BOOTSTRAP_FUNDING = 842_000n + 100_000n

/** The pool logicsig program for (asset, ALGO) on the given Tinyman v2 app. Its address is the pool. */
export function poolProgram(tinymanApp: bigint, assetId: bigint): Uint8Array {
  const hex = POOL_TEMPLATE
  const p = new Uint8Array(hex.length / 2)
  for (let i = 0; i < p.length; i++) p[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  const v = new DataView(p.buffer)
  v.setBigUint64(3, tinymanApp)
  v.setBigUint64(11, assetId)
  v.setBigUint64(19, 0n) // asset 2 is ALGO
  return p
}
