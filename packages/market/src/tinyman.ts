/**
 * Tinyman v2, as far as Qwoop needs it: the pool logicsig of an (asset, ALGO) pair, which the
 * factory recomputes on chain (`tinymanPoolAddress`), what bootstrapping that pool costs, a pool's
 * state as its local state holds it, and the output of a fixed-input swap (the API, the indexer's
 * keepers and the reserve watch all read pools through these).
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

/** A Tinyman v2 (asset, ALGO) pool's state, as its local state in the Tinyman app holds it; a field is undefined when that key is missing. */
export interface TinymanPoolState {
  /** asset_1_reserves: the token. */
  readonly reserveAsset?: bigint
  /** asset_2_reserves: ALGO. */
  readonly reserveAlgo?: bigint
  /** issued_pool_tokens. */
  readonly issued?: bigint
  /** total_fee_share: the fee on a swap's input, in basis points. */
  readonly feeBps?: bigint
}

/** One local-state entry: algod gives the key as bytes, the indexer's REST answer as base64. */
export interface StateKeyValue {
  readonly key: Uint8Array | string
  readonly value: { readonly uint?: bigint | number }
}

const KEYS: Record<string, keyof TinymanPoolState> = {
  asset_1_reserves: 'reserveAsset',
  asset_2_reserves: 'reserveAlgo',
  issued_pool_tokens: 'issued',
  total_fee_share: 'feeBps',
}

const latin1 = (b: Uint8Array): string => String.fromCharCode(...b)

/** The reserves, pool tokens and fee of a Tinyman v2 pool from its local state (keyValue of accountApplicationInformation). */
export function decodeTinymanPoolState(keyValue: readonly StateKeyValue[] | undefined): TinymanPoolState {
  const out: { -readonly [K in keyof TinymanPoolState]: bigint } = {}
  for (const kv of keyValue ?? []) {
    const field = KEYS[typeof kv.key === 'string' ? atob(kv.key) : latin1(kv.key)]
    if (field !== undefined) out[field] = BigInt(kv.value.uint ?? 0)
  }
  return out
}

/** Tinyman v2's default total_fee_share (0.3%): what a pool is bootstrapped with. */
export const TINYMAN_DEFAULT_FEE_BPS = 30n

/**
 * Tinyman v2's output for a fixed input: the pool keeps `feeBps` of the input (rounded up), the
 * rest trades on the constant product. Never more than the pool pays.
 */
export function tinymanSwapOut(pool: { readonly reserveAsset: bigint; readonly reserveAlgo: bigint }, buy: boolean, amountIn: bigint, feeBps: bigint): bigint {
  const [rin, rout] = buy ? [pool.reserveAlgo, pool.reserveAsset] : [pool.reserveAsset, pool.reserveAlgo]
  const net = amountIn - (amountIn * feeBps + 9_999n) / 10_000n
  return net > 0n ? (net * rout) / (rin + net) : 0n
}
