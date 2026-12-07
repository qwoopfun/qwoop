/**
 * Pact V2 ("managed weighted" pools), as far as the Terminal needs it: which app is a real Pact
 * pool of (ALGO, token), what a swap on it pays out, and what its Swapped event says. Pure, no I/O:
 * the caller reads the app's creator and global state (algod or the indexer) and passes them in.
 *
 * Checked against mainnet on 7 Dec 2026 (pool 3662410374, a 20 USDC sell): the math below gives
 * the 201,742,173 microAlgo the chain paid, to the unit.
 *
 * How a swap runs: the trader sends the input (a payment or an asset transfer) to the VAULT's
 * address, then calls the POOL app with swap(txn,uint64)uint64 (the deposit, the minimum out).
 * The pool calls the vault, which pays the output to the trader. One vault holds the funds of every
 * pool, so a Pact pool is told apart only by its app id: never trust an id without these checks.
 *
 * Pact can upgrade its factory, vault and pools from its admin account (PACTFIST…), which signed with
 * a single ed25519 key, no rekey, as read on chain on 7 Dec 2026; no timelock was found. The Terminal
 * says so next to every Pact trade.
 */

/** Pact V2 on mainnet. No other network has it for Qwoop: elsewhere the Terminal stays on Tinyman. */
export const PACT_MAINNET = {
  factory: 3656084442n,
  factoryAddress: 'H2XDAFUDTEPTN24HNUAZI6RCKQ2KDIIO45U767FEHGSGSEGCWWOK4QEIXM',
  vault: 3656084807n,
  vaultAddress: '7FSDP27MVWXOUT55I2GNQIEF6OFDFWFJBD3GIZQ4VJHZHXCLFOG2X3PZGM',
} as const
export type PactIds = { factory: bigint; factoryAddress: string; vault: bigint; vaultAddress: string }

/** swap(txn,uint64)uint64 on a pool. */
export const PACT_SWAP_SELECTOR = Uint8Array.from([0x03, 0x59, 0x42, 0xb0])
/** The pool's Swapped event: trader(32) asset_in amount_in asset_out amount_out (the trader's net). */
export const PACT_SWAPPED_PREFIX = Uint8Array.from([0xad, 0xaa, 0x71, 0xc9])
/** The widest swap fee the Terminal routes through (1%): a pricier pool is left out. */
export const PACT_MAX_SWAP_FEE_BPS = 100n

/** A Pact pool of ALGO and one token, as its global state reads. */
export interface PactPool {
  app: bigint
  /** The token (Pact's asset_b; ALGO, id 0, is always asset_a). */
  asset: bigint
  swapFeeBps: bigint
  managerFeeBps: bigint
  /** ALGO in the pool, microAlgo. */
  reserveAlgo: bigint
  /** The token in the pool, base units. */
  reserveAsset: bigint
}

/** One global state entry, as algod or the indexer gives it (key decoded to text, uint or bytes). */
export interface StateEntry {
  key: string
  uint?: bigint
  bytes?: Uint8Array
}

/**
 * The pool, or why it is not one the Terminal trades on. A pool counts only when the Pact factory
 * created it, it names that factory and vault, it is bootstrapped, open to anyone, an ALGO pair
 * weighted 50/50, and its swap fee is at most PACT_MAX_SWAP_FEE_BPS.
 */
export function pactPoolOf(app: bigint, creator: string, state: readonly StateEntry[], ids: PactIds = PACT_MAINNET): { pool: PactPool } | { reason: string } {
  if (creator !== ids.factoryAddress) return { reason: 'not created by the Pact factory' }
  const u = new Map<string, bigint>()
  for (const e of state) if (e.uint !== undefined) u.set(e.key, e.uint)
  const need = (k: string) => u.get(k)
  if (need('factory') !== ids.factory) return { reason: 'names another factory' }
  if (need('vault') !== ids.vault) return { reason: 'names another vault' }
  if (need('bootstrapped') !== 1n) return { reason: 'not bootstrapped' }
  if ((need('must_allowlist') ?? 0n) !== 0n) return { reason: 'trading is allowlisted' }
  if (need('asset_a') !== 0n) return { reason: 'not an ALGO pair' }
  const asset = need('asset_b')
  if (asset === undefined || asset <= 0n) return { reason: 'no token' }
  if (need('weight_a') !== 5000n) return { reason: 'not weighted 50/50' }
  const swapFeeBps = need('swap_fee_bps')
  if (swapFeeBps === undefined || swapFeeBps > PACT_MAX_SWAP_FEE_BPS) return { reason: 'swap fee above 1%' }
  const reserveAlgo = need('reserve_a')
  const reserveAsset = need('reserve_b')
  if (reserveAlgo === undefined || reserveAsset === undefined) return { reason: 'no reserves' }
  return { pool: { app, asset, swapFeeBps, managerFeeBps: need('manager_fee_bps') ?? 0n, reserveAlgo, reserveAsset } }
}

/**
 * What a swap of `amountIn` pays the trader: the fee (rounded up) comes off the input, the rest
 * trades at the constant product, and the pool manager's cut (a share of the fee rate) comes off
 * the output. `buy`: ALGO in, tokens out; otherwise tokens in, ALGO out.
 */
export function pactSwapOut(p: Pick<PactPool, 'swapFeeBps' | 'managerFeeBps' | 'reserveAlgo' | 'reserveAsset'>, buy: boolean, amountIn: bigint): bigint {
  if (amountIn <= 0n) return 0n
  const [rIn, rOut] = buy ? [p.reserveAlgo, p.reserveAsset] : [p.reserveAsset, p.reserveAlgo]
  const fee = (amountIn * p.swapFeeBps + 9_999n) / 10_000n
  const net = amountIn - fee
  if (net <= 0n || rIn + net <= 0n) return 0n
  const out = (rOut * net) / (rIn + net)
  const cut = (out * ((p.swapFeeBps * p.managerFeeBps) / 10_000n)) / 10_000n
  return out - cut
}

const u64 = (b: Uint8Array, at: number): bigint => {
  let v = 0n
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[at + i]!)
  return v
}

/** A pool's Swapped event, or null for any other log. */
export function decodePactSwapped(log: Uint8Array): { trader: Uint8Array; assetIn: bigint; amountIn: bigint; assetOut: bigint; amountOut: bigint } | null {
  if (log.length !== 4 + 32 + 32 || !PACT_SWAPPED_PREFIX.every((v, i) => log[i] === v)) return null
  return { trader: log.slice(4, 36), assetIn: u64(log, 36), amountIn: u64(log, 44), assetOut: u64(log, 52), amountOut: u64(log, 60) }
}

/** Whether app args are a pool swap (the selector and an 8-byte minimum out). */
export function isPactSwap(args: readonly Uint8Array[] | undefined): boolean {
  const a = args?.[0]
  return a !== undefined && a.length === 4 && PACT_SWAP_SELECTOR.every((v, i) => a[i] === v) && args![1]?.length === 8
}
