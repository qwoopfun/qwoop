import { randomUUID } from 'node:crypto'
import { type AlgorandClient, microAlgo, populateAppCallResources } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import rewardsSpec from '@qwoop/contracts/artifacts/qwoop_rewards/QwoopRewards.arc56.json' with { type: 'json' }
import rewardsV2Spec from '@qwoop/contracts/artifacts/qwoop_rewards_v2/QwoopRewardsV2.arc56.json' with { type: 'json' }
import { type QwoopDb, currentFactory } from '@qwoop/db'
import { PACT_MAINNET, PACT_SWAP_SELECTOR, type PactPool, TINYMAN_DEFAULT_FEE_BPS, bestSplit, decodeTinymanPoolState, pactLeg, pactPoolOf, pactSwapOut, parseThesis, poolProgram, textProblem, thesisNote, type ThesisKind, tinymanLeg, tinymanSwapOut, windowClaimHold } from '@qwoop/market'
import { sql } from 'kysely'
import { MAINNET_GENESIS_HASH } from '../startup.js'
import algosdk from 'algosdk'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { FACTORY_KINDS, type FactoryKind, type FactoryVersion, factoryKinds } from '../factories.js'
import { type LaunchRef, factoryField, resolveFactory } from '../launch.js'
import { LOCKER_METHODS, isLockerMethod, lockerPlanner, lockerSpec } from '../locker.js'
import { ORDERS_METHODS, isOrdersMethod, ordersPlanner, ordersSpec } from '../orders.js'
import { abiReturnU64, algodStatus, appCounter, isNotFound, nodeBusy } from '../algod.js'
import { holderTokens } from '../holderFee.js'
import { ipGroup } from '../ip.js'
import { hashIp } from '../session.js'
import { poolAlert, tinymanAlarm } from '../poolwatch.js'
import { authorShareOf, boundCall, callNote, splitTerminalFee } from '../callRewards.js'
import { LateConfirmations, recordConfirmation } from '../confirmation.js'
import { chainFor, isRefCode, payableLevels, REF_MIN_MICRO, refNote } from '../referrals.js'
import { MIN_SPENDABLE_MICRO, SIM_FEE } from '../sponsor.js'
import { treasuryOf } from '../stats.js'
import { type TokenLinks, cleanLinks, linksBody } from './links.js'
import { assetIdField, u64, uint } from '../schemas.js'
import { address } from './public.js'

/** The methods a client can ask a group for. */
export const TX_METHODS = ['launch', 'deposit', 'buy', 'sell', 'claimWindow', 'claimTokens', 'claimCreatorFees', 'claimRewards', 'marketBuy', 'marketSell', ...LOCKER_METHODS, ...ORDERS_METHODS] as const
export type TxMethod = (typeof TX_METHODS)[number]

/**
 * The Terminal fee on every Tinyman or Pact swap Qwoop builds: 1% (7 Dec; 0.5% from 3 Dec), on top
 * of the pool's own fee, the same on a buy and a sell, for everyone. Plain payments in the group,
 * shown before signing: the referrers' shares (src/referrals.ts), the share of the author of the
 * call the trader liked (src/callRewards.ts), TREASURY_BPS to the treasury QwoopBuyback pays, and
 * the rest to QwoopBuyback, whose next poke splits it like the platform fees. With terminalFeeTo
 * 'treasury' that rest goes to the treasury as well (6 Dec). Not in any contract: it can change.
 */
export const DEFAULT_TERMINAL_FEE_BPS = 100
/**
 * The $QWOOP holders' discount (7 Dec): a wallet with at least 100,000 $QWOOP, in it or in the Qwoop
 * Locker (22 Dec), pays 0.8% instead of 1%, split the same way. The site only says "discounted fees".
 */
export const HOLDER_MIN_TOKENS = 100_000n * 1_000_000n
export const HOLDER_FEE_BPS = 80n
const SWAP_METHODS: ReadonlySet<TxMethod> = new Set(['buy', 'sell', 'marketBuy', 'marketSell'])

/** A built group waits at most this long for the wallet's signature, and never past its validity. */
const QUOTE_TTL_MS = 2 * 60_000
/**
 * The group is valid for this many rounds (~1 minute), so a stale signature cannot land later. The
 * browser's guard refuses a wider window (apps/web/lib/guard.ts MAX_VALIDITY_ROUNDS): raise both
 * together, the guard first.
 */
const VALIDITY_ROUNDS = 20n
/** A round's shortest likely length, for turning the validity window into time (mainnet: ~2.8 s). */
const MIN_ROUND_MS = 2_500
const MAX_QUOTES = 20_000
/**
 * Live quotes one IP may hold, and one sender from that same IP: building costs simulations, so it
 * is capped before them. The sender in a request is not signed, so the sender cap never counts
 * quotes asked from other IPs: nobody can lock an address out by asking quotes in its name.
 */
const MAX_QUOTES_PER_IP = 20
const MAX_QUOTES_PER_SENDER = 5
/** The widest slippage a request may ask for (bps); a pool sell's Terminal fee is never taken on less. */
const SLIPPAGE_CAP_BPS = 5_000n
/**
 * Curve boxes a launch group names: c||N for the launch the quote saw, and the next ones, so the
 * group still lands when other tokens launch while the creator signs (all 8 references of the call).
 */
const LAUNCH_BOX_REFS = 8
/** At most this many references (accounts, assets, apps, boxes) in one app call. */
const MAX_APP_REFS = 8
const utf8 = (s: string) => new TextEncoder().encode(s)

/** What a launch group that lost its race says (algod: "invalid Box reference"). */
export const LAUNCH_RACED = 'Another token launched at the same moment. Nothing was sent; build it again.'
/** A box the group names was not there when the node ran it (any group but a launch). */
export const CHAIN_MOVED = 'The chain changed while you were signing. Nothing was sent; build it again.'

/** The name of launch `id`'s curve box on a factory: "c" + the id as 8 bytes, big-endian. */
export function curveBoxName(id: bigint): Uint8Array {
  return new Uint8Array([0x63, ...algosdk.bigIntToBytes(id, 8)])
}

/** References one app call names, all kinds together (at most MAX_APP_REFS). */
export function appCallRefs(t: algosdk.Transaction): number {
  const c = t.applicationCall
  if (c === undefined) return 0
  return c.accounts.length + c.foreignApps.length + c.foreignAssets.length + c.boxes.length
}

/** Live quotes from this IP, and for this sender from this same IP; expired ones are dropped on the way. */
export function countOpenQuotes(quotes: Map<string, { address: string; ipHash: Buffer; expiresAt: number }>, sender: string, ipHash: Buffer, now: number): { fromIp: number; fromSender: number } {
  let fromIp = 0
  let fromSender = 0
  for (const [id, q] of quotes) {
    if (q.expiresAt < now) {
      quotes.delete(id)
      continue
    }
    if (!q.ipHash.equals(ipHash)) continue
    fromIp++
    if (q.address === sender) fromSender++
  }
  return { fromIp, fromSender }
}

/** A Falcon-1024 signature (pqsig), native or in a logicsig. */
const isFalconSigned = (stxn: algosdk.SignedTransaction) => stxn.pqsig !== undefined || stxn.lsig?.pqsig !== undefined

/** The 2 more min fees a Falcon signature costs to verify (min fee 0.001 ALGO). */
const FALCON_SURCHARGE = 2_000n
/** The most a wallet may raise a lone transaction's fee on its own: a few surcharges, never a drain. */
const MAX_OWN_RAISE = 10_000n

/**
 * Whether the wallet signed what was built. Byte for byte, with one allowance: a Falcon wallet (Pera
 * Quantum Account) raises the fee of a lone transaction by the Falcon surcharge itself before it
 * signs. That raise is accepted when the transaction is in no group (in a group it would break the
 * group id), the fee only went up, by at most MAX_OWN_RAISE, and every other field is unchanged: the
 * signer alone pays it. Returns the raise (0 for an exact match), or null for a mismatch.
 */
export function signedAsBuilt(stxn: algosdk.SignedTransaction, built: Uint8Array): bigint | null {
  const got = algosdk.encodeUnsignedTransaction(stxn.txn)
  if (Buffer.from(got).equals(Buffer.from(built))) return 0n
  if (!isFalconSigned(stxn)) return null
  const want = algosdk.decodeUnsignedTransaction(built)
  if (want.group !== undefined && want.group.some((b) => b !== 0)) return null
  const raise = stxn.txn.fee - want.fee
  if (raise <= 0n || raise > MAX_OWN_RAISE) return null
  const back = stxn.txn.toEncodingData()
  back.set('fee', want.fee)
  return Buffer.from(algosdk.encodeUnsignedTransaction(algosdk.Transaction.fromEncodingData(back))).equals(Buffer.from(built)) ? raise : null
}

/**
 * The id the main transaction lands under: the one the wallet signed. A Falcon wallet's own fee raise
 * (signedAsBuilt) changes the id of what was built, and the route waits for, settles and reports the
 * landed one, so it must not follow the built id (Neon review 17 Dec, #10).
 */
export function sentTxid(built: algosdk.Transaction, signed: algosdk.SignedTransaction | undefined): string {
  return (signed?.txn ?? built).txID()
}

/**
 * The checks on one signed transaction of a kept group, past the byte-for-byte match: a signature
 * is there (ed25519, multisig, logicsig, or a Falcon pqsig, native or in a logicsig), and the
 * Falcon surcharge the quote counted matches the signature. Null when it passes.
 */
export function checkSignature(stxn: algosdk.SignedTransaction, q: { falcon: boolean; carrierIdx: number | null }, ownRaise = 0n): { status: number; error: string; message?: string } | null {
  const pq = isFalconSigned(stxn)
  if (stxn.sig === undefined && stxn.msig === undefined && stxn.lsig === undefined && stxn.pqsig === undefined) return { status: 400, error: 'signature_missing' }
  // a Falcon signature costs more to verify: a group built without the surcharge would be refused for its fee,
  // unless the wallet already raised the fee of its lone transaction by the surcharge itself (Pera does)
  if (pq && !q.falcon && ownRaise < FALCON_SURCHARGE) return { status: 409, error: 'falcon_rebuild', message: 'This account is a Falcon account. Build it again.' }
  // the sponsor pays the surcharge only for a Falcon signature, not for a plain key or any other logicsig
  if (q.falcon && q.carrierIdx !== null && !pq) return { status: 400, error: 'not_falcon', message: 'This quote was built for a Falcon account. Build it again.' }
  return null
}

/** The token a swap group trades: the first asset it transfers or opts into, else the first non-ALGO asset a call names. */
export function tradedAsset(txns: readonly algosdk.Transaction[]): bigint | null {
  for (const t of txns) if (t.assetTransfer !== undefined && t.assetTransfer.assetIndex > 0n) return t.assetTransfer.assetIndex
  for (const t of txns) for (const a of t.applicationCall?.foreignAssets ?? []) if (a > 0n) return a
  return null
}

/**
 * The ALGO a pool sell's Terminal fee is taken on: the output the simulation of this very sell gave
 * (the second pass is built from it), so the fee is 1% of the trade whatever slippage the client asks.
 * It used to be the minimum ALGO out, which a 50% slippage halved, and the fee with it (API review of
 * 17 Dec, #2). Before the output is known (the first pass) the minimum out, which is 0 there.
 */
export function sellFeeBase(minOut: bigint, out: bigint | null): bigint {
  return out !== null && out > 0n ? out : minOut
}

/** Whether a client's own minOut is below the widest slippage allowed on the expected output. */
export function minOutTooLow(explicitMin: bigint | undefined, out: bigint | null): boolean {
  return explicitMin !== undefined && out !== null && explicitMin < (out * (10_000n - SLIPPAGE_CAP_BPS)) / 10_000n
}

/** UTF-8 bytes of a string (the ASA fields are limited in bytes, not in characters). */
const bytesOf = (s: string) => Buffer.byteLength(s, 'utf8')
/**
 * Format and control characters: bidi overrides, zero-width marks and the like hide what a name shows.
 * The emoji joiners (U+200C/U+200D) stay, as in cleanLabel: they only build emoji. Tag characters
 * (subdivision flags) do not: cleanLabel keeps them, and on their own they show as nothing.
 */
const HIDDEN = /(?![\u200C\u200D])[\p{Cf}\p{Cc}]/u

/** What is wrong with a launch's name, ticker or image link, in words for the creator; null when nothing. */
export function launchFieldProblem(f: { name: string; unitName: string; url: string }): string | null {
  if (HIDDEN.test(f.name)) return 'The name has hidden characters (such as text-direction marks). Remove them and try again.'
  if (bytesOf(f.name) > 32) return `The name is too long: at most 32 bytes, and it has ${bytesOf(f.name)} (letters with accents and emoji take 2 to 4 bytes each).`
  if (bytesOf(f.unitName) > 8) return 'The ticker is too long: at most 8 letters or digits.'
  if (HIDDEN.test(f.url)) return 'The image link has hidden characters. Paste it again.'
  if (bytesOf(f.url) > 96) return `The image link is too long: at most 96 bytes, and it has ${bytesOf(f.url)}.`
  return null
}

interface Quote {
  id: string
  method: TxMethod
  address: string
  ipHash: Buffer
  /** Exact unsigned bytes of every transaction of the group, in order. */
  unsigned: Uint8Array[]
  txns: algosdk.Transaction[]
  /** Indexes the user signs. */
  userIdx: number[]
  /** Index of the sponsor's fee carrier, or null when the user pays the fee. */
  carrierIdx: number | null
  /** The transaction whose logs and return value are the result. */
  mainIdx: number
  /** A split trade's swap calls (the first is mainIdx): the result adds up their outputs. */
  legIdx?: number[]
  /** The launch the group trades or claims on (for the live channel), or null. */
  launch: LaunchRef | null
  feeMicro: bigint
  /** Sponsored as a group that is not a trade (a claim, a lock, a launch): counted under the sponsor's own cap for those. */
  nonTrade: boolean
  /** The quote counted 2 more min fees per user transaction for a Falcon-1024 signature (pqsig). */
  falcon: boolean
  expiresAt: number
  /** The link's referrer, bound to the trader once this group is confirmed (src/referrals.ts). */
  refPending: string | null
  /** A launch's website and socials from the launch form, saved on the new token once it is confirmed. */
  links: Partial<TokenLinks> | null
}

/** A simulation the contract refused: the assertion's message when the ARC-56 source map has it. */
class Refused extends Error {}

/** Why qwoop.fun does not build a held Window claim yet (packages/market holds.ts). */
const heldWords = (until: Date) =>
  `Window share claims for this token open on qwoop.fun on ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC, together with token locks. Your share stays in the contract, whole, in your name.`

/**
 * At most `max` calls at once; up to `queue` more wait their turn, past that the request is
 * answered 503 busy. Simulations are the dearest node calls the API makes for anyone who asks.
 */
export function concurrencyLimit(max: number, queue = max * 4): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async (fn) => {
    if (active >= max) {
      if (waiting.length >= queue) throw Object.assign(new Error('busy'), { statusCode: 503, publicError: 'busy' })
      // the slot is handed over by the call that finishes, so `active` stays as it is
      await new Promise<void>((resolve) => waiting.push(resolve))
    } else active++
    try {
      return await fn()
    } finally {
      const next = waiting.shift()
      if (next !== undefined) next()
      else active--
    }
  }
}

/** Groups one IP (an IPv6 /64) may be building at once: a build holds a simulation slot for its whole length. */
export const MAX_BUILDS_PER_IP = 2
/** How long one simulation (or the resource filling, which is one) may take before the request is answered busy. */
export const SIMULATE_TIMEOUT_MS = 10_000

/**
 * At most `max` things at once per key. `take` is synchronous, so a route that takes its slot before
 * its first await cannot be overtaken by its own concurrent requests; `release` goes in a finally.
 */
export function perKeyLimit(max: number): { take(key: string): boolean; release(key: string): void; size(): number } {
  const held = new Map<string, number>()
  return {
    take(key) {
      const n = held.get(key) ?? 0
      if (n >= max) return false
      held.set(key, n + 1)
      return true
    },
    release(key) {
      const n = (held.get(key) ?? 0) - 1
      if (n > 0) held.set(key, n)
      else held.delete(key)
    },
    size: () => held.size,
  }
}

/** The error a build answers with when the node is too slow or the queue is full: 503 busy, retry later. */
const busy = () => Object.assign(new Error('busy'), { statusCode: 503, publicError: 'busy' })

/** `p`, or a 503 busy after `ms` (the work itself is not stopped: use an abort signal where the call takes one). */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(busy()), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

type ErrorMap = Map<number, string>

function errorMap(spec: unknown): ErrorMap {
  const m: ErrorMap = new Map()
  const info = (spec as { sourceInfo?: { approval?: { sourceInfo?: { pc: number[]; errorMessage?: string }[] } } }).sourceInfo?.approval?.sourceInfo ?? []
  for (const s of info) if (s.errorMessage) for (const pc of s.pc) m.set(pc, s.errorMessage)
  return m
}

/**
 * The contract's message for an algod failure ("... assert failed pc=1234 ..."), or a short generic
 * one. `others` maps the other apps a group may call (QwoopRewards) to their own messages.
 */
export function explain(failure: string, errors: ErrorMap, factoryAppId: bigint, others?: ReadonlyMap<bigint, ErrorMap>, method?: string): string {
  // a launch group names the curve boxes of the next launch ids; it fails like this only when more
  // tokens launched while the creator signed than the group has room for. Any other group: its state moved
  if (/invalid Box reference/i.test(failure)) return method === undefined || method === 'launch' ? LAUNCH_RACED : CHAIN_MOVED
  const app = /app=(\d+)/.exec(failure)
  const pc = /pc=(\d+)/.exec(failure)
  if (pc) {
    const appId = app ? BigInt(app[1]!) : factoryAppId
    const msg = (appId === factoryAppId ? errors : others?.get(appId))?.get(Number(pc[1]))
    if (msg) return msg
  }
  if (/overspend/.test(failure)) return 'insufficient balance for this amount and the minimum balance'
  if (/asset \d+ missing from|not opted in/.test(failure)) return 'account not opted in to the asset'
  if (/below min/.test(failure)) return 'account would drop below its minimum balance'
  return failure.replace(/\s+/g, ' ').slice(0, 300)
}

function innerCount(r: algosdk.modelsv2.PendingTransactionResponse): number {
  let n = 0
  for (const i of r.innerTxns ?? []) n += 1 + innerCount(i)
  return n
}

/** What the first inner transaction of a Tinyman swap pays out (the swap's output). */
function swapOutput(r: algosdk.modelsv2.PendingTransactionResponse): bigint | null {
  for (const i of r.innerTxns ?? []) {
    const t = i.txn.txn
    if (t.payment) return t.payment.amount
    if (t.assetTransfer) return t.assetTransfer.amount
  }
  return null
}

/**
 * A split Terminal trade's two legs (routing v2 (a)), added to `g` in this order: the deposit into
 * Pact's vault, the Pact swap (`legMins[1]`; it carries the group's fee, `mainFee`), the deposit into
 * the Tinyman pool, the Tinyman swap (fixed input, `legMins[0]`). Each input sits right before its
 * swap, as the browser's guard requires. The Pact swap comes first because the API fills the group's
 * shared references (populateAppCallResources) into the first app call with room: there they land on
 * the Pact call, as on a Pact trade today, and never on the Tinyman call, whose references the guard
 * holds to the token's own pool. A minimum of 0 (the first pass) is written as 1.
 */
export function addSplitLegs(
  g: ReturnType<AlgorandClient['newGroup']>,
  o: { sender: string; asset: bigint; buy: boolean; tinymanApp: bigint; pact: { vault: bigint; vaultAddress: string }; split: Pick<SplitVenue, 'tinymanIn' | 'pactIn'> & { tinyman: { pool: string }; pact: { app: bigint } }; legMins: readonly bigint[]; note: Uint8Array; mainFee: bigint },
): void {
  const fee = (v: bigint) => ({ staticFee: microAlgo(v), validityWindow: VALIDITY_ROUNDS })
  const min = (m: bigint | undefined) => algosdk.bigIntToBytes(m !== undefined && m > 0n ? m : 1n, 8)
  const deposit = (receiver: string, amount: bigint) =>
    o.buy ? g.addPayment({ sender: o.sender, receiver, amount: microAlgo(amount), ...fee(0n) }) : g.addAssetTransfer({ sender: o.sender, receiver, assetId: o.asset, amount, ...fee(0n) })
  deposit(o.pact.vaultAddress, o.split.pactIn)
  // the vault's boxes of the pair, by asset id (ALGO's is 0)
  g.addAppCall({
    sender: o.sender,
    appId: o.split.pact.app,
    args: [PACT_SWAP_SELECTOR, min(o.legMins[1])],
    appReferences: [o.pact.vault],
    assetReferences: [o.asset],
    boxReferences: [
      { appId: o.pact.vault, name: algosdk.bigIntToBytes(0n, 8) },
      { appId: o.pact.vault, name: algosdk.bigIntToBytes(o.asset, 8) },
    ],
    note: o.note,
    ...fee(o.mainFee),
  })
  deposit(o.split.tinyman.pool, o.split.tinymanIn)
  g.addAppCall({
    sender: o.sender,
    appId: o.tinymanApp,
    args: [utf8('swap'), utf8('fixed-input'), min(o.legMins[0])],
    accountReferences: [o.split.tinyman.pool],
    assetReferences: [o.asset, 0n],
    note: o.note,
    ...fee(0n),
  })
}

/**
 * Whether a split group's Tinyman call still names only what the browser's guard allows after the
 * references were filled in: the token's own pool, the token and ALGO, no app, no box.
 */
export function tinymanLegClean(t: algosdk.Transaction, pool: string, asset: bigint): boolean {
  const c = t.applicationCall
  if (c === undefined) return false
  return c.accounts.every((a) => a.toString() === pool) && c.foreignAssets.every((a) => a === asset || a === 0n) && c.foreignApps.length === 0 && c.boxes.length === 0
}

/** One part of a group: built again for each pass, with the fee and the minimum output of that pass. */
type Compose = (o: { minOut: bigint; out?: bigint | null; mainFee: bigint; carrier: { sender: string; fee: bigint } | null; legMins?: readonly bigint[] }) => Promise<Composed>

/**
 * A built group. `legs`: a split Terminal trade's swaps (routing v2 (a)), each read for its own
 * output; the next pass gets one minimum out per leg (`legMins`) in the same order. `route`: what
 * each leg takes in, shown before signing.
 */
interface Composed {
  txns: algosdk.Transaction[]
  mainIdx: number
  terminalFee?: bigint
  refPending?: string | null
  feeDiscount?: boolean
  callAuthor?: string
  callAuthorFee?: bigint
  legs?: { idx: number; read: (r: algosdk.modelsv2.PendingTransactionResponse) => bigint | null }[]
  route?: { tinymanIn: bigint; pactIn: bigint }
}

/**
 * Each leg's minimum out from its simulated output: the slippage on each, or, with a client's own
 * minimum for the whole trade, that minimum shared in proportion to the legs' outputs, rounded up
 * (so the legs' minimums add up to at least it). A leg with no output gets 0, which the caller refuses.
 */
export function legMinimums(legOuts: readonly (bigint | null)[], out: bigint | null, slippageBps: bigint, explicitMin: bigint | undefined): bigint[] {
  return legOuts.map((o) => {
    if (o === null || o <= 0n) return 0n
    if (explicitMin !== undefined && out !== null && out > 0n) return (explicitMin * o + out - 1n) / out
    return (o * (10_000n - slippageBps)) / 10_000n
  })
}

interface Plan {
  compose: Compose
  /** The ALGO the trade moves (for the "no sponsoring under 1 ALGO" rule), or null for claims and launches. */
  trade: (simOut: bigint | null) => bigint | null
  /** A cashback claim's payout (for the "no sponsoring under 0.25 ALGO" rule). */
  claim?: bigint
  /** Whether the result is an output that slippage protects. */
  slippage: boolean
  /** A sell through a pool: its sponsoring goes by the minimum ALGO out, its Terminal fee by the simulated output (sellFeeBase). */
  poolSell?: boolean
  /** Reads the expected output from the simulation of the main transaction. */
  output: (r: algosdk.modelsv2.PendingTransactionResponse) => bigint | null
  launch: LaunchRef | null
  /** A launch's links, cleaned (routes/links.ts). */
  links?: Partial<TokenLinks> | null
  /** A limit order's payment for the orders contract's opt-in to a new token (src/orders.ts), shown before signing. */
  contractOptIn?: bigint
}

/**
 * Builds the groups users sign. The API composes every
 * transaction, so a user cannot slip anything into a group the sponsor pays for:
 *
 * 1. simulate the group as asked (minimum output 0, a generous fee) to read the expected output,
 *    the inner transactions it triggers and any refusal by the contract, with its message;
 * 2. build it again with the real fee (min fee x every transaction, inner ones included) and the
 *    minimum output under the slippage, references filled in by simulation;
 * 3. keep the exact bytes under a quote id for two minutes; the user signs their part in the wallet;
 * 4. at submit, every signed transaction must match the kept bytes exactly; only then does the
 *    sponsor sign its 0 ALGO fee carrier (under the caps) and the group is sent.
 *
 * Signatures are checked by algod itself (ed25519, multisig, rekeyed, logicsig and Falcon pqsig
 * accounts alike): a bad one rejects the whole group, which costs nobody anything.
 *
 * Several factories: a launch lives on the factory that created it (each numbers its launches
 * from 0), so a group for a launch calls that factory; the request names it with `factoryAppId`,
 * or leaves it out for the current one. New launches always go to the current factory. Before a
 * group is kept (and so before the sponsor can pay for it), every app it calls must be one this
 * API serves: a configured factory, QwoopRewards or Tinyman.
 *
 * Several versions: each factory is called through the ARC-56 of the version it runs (found from
 * its code on chain, src/factories.ts), its refusals are read with that artifact's source map, and
 * the groups follow its rules. On qwoop-factory/2 a first deposit pays the bigger deposit box
 * (depositBoxMbr), and a depositor's first buy pays a balance box of its own: the vesting share
 * stays in the deposit box and never becomes the balance, as it does on 1.1.
 */
export const txRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config, sponsor, rewards } = app.deps
  const algod = algorand.client.algod
  const factories = config.factoryAppIds
  const current = currentFactory(factories)
  // each factory's refusals read through the source map of the version it runs; a factory's map is
  // known once its version is (every group asks for it before it simulates anything)
  const errorsByVersion = new Map<FactoryVersion, ErrorMap>(FACTORY_KINDS.map((k) => [k.version, errorMap(k.spec)]))
  const errorsOf = new Map<bigint, ErrorMap>()
  const rewardsErrors: [bigint, ErrorMap][] = [
    ...(config.rewardsAppId !== undefined ? [[config.rewardsAppId, errorMap(rewardsSpec)] as [bigint, ErrorMap]] : []),
    ...(config.rewardsV2AppId !== undefined ? [[config.rewardsV2AppId, errorMap(rewardsV2Spec)] as [bigint, ErrorMap]] : []),
  ]
  if (config.lockerAppId !== undefined) rewardsErrors.push([config.lockerAppId, errorMap(lockerSpec)])
  if (config.ordersAppId !== undefined) rewardsErrors.push([config.ordersAppId, errorMap(ordersSpec)])
  const why = (failure: string, method?: string) => explain(failure, errorsOf.get(current) ?? new Map(), current, new Map([...errorsOf, ...rewardsErrors]), method)
  const kinds = factoryKinds(algod, config.factoryVersions)
  /** The version a served factory runs (its ARC-56, its rules). */
  async function kindOf(f: bigint): Promise<FactoryKind> {
    if (!factories.includes(f)) throw Object.assign(new Error('unknown_factory'), { statusCode: 400 })
    const k = await kinds(f)
    errorsOf.set(f, errorsByVersion.get(k.version)!)
    return k
  }
  const quotes = new Map<string, Quote>()
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, q] of quotes) if (q.expiresAt < now) quotes.delete(id)
  }, 30_000)
  sweep.unref()
  app.addHook('onClose', async () => clearInterval(sweep))

  const factoryClients = new Map<bigint, AppClient>()
  /** The factory's app client, through the ARC-56 of its version. */
  async function factoryOf(f: bigint): Promise<AppClient> {
    let c = factoryClients.get(f)
    if (c === undefined) {
      c = algorand.client.getAppClientById({ appSpec: JSON.stringify((await kindOf(f)).spec), appId: f })
      factoryClients.set(f, c)
    }
    return c
  }
  // each rewards app through its own ARC-56 (claim keeps its signature in both)
  const rewardsApps = new Map<bigint, AppClient>([
    ...(config.rewardsAppId !== undefined ? [[config.rewardsAppId, algorand.client.getAppClientById({ appSpec: JSON.stringify(rewardsSpec), appId: config.rewardsAppId })] as const] : []),
    ...(config.rewardsV2AppId !== undefined ? [[config.rewardsV2AppId, algorand.client.getAppClientById({ appSpec: JSON.stringify(rewardsV2Spec), appId: config.rewardsV2AppId })] as const] : []),
  ])
  /** The only apps a kept group may call. */
  const servedApps = new Set<bigint>([...factories, config.tinymanAppId, ...rewardsApps.keys(), ...(config.lockerAppId !== undefined ? [config.lockerAppId] : []), ...(config.ordersAppId !== undefined ? [config.ordersAppId] : [])])
  // Pact V2 (7 Dec): a token with no Tinyman pool trades on its Pact pool; mainnet only unless set
  const pact = config.pact !== undefined ? config.pact : config.genesisHash === MAINNET_GENESIS_HASH ? PACT_MAINNET : null
  /** Pact pool apps checked on chain (pactPoolOf): a kept group may call these too. */
  const pactApps = new Set<bigint>()
  const served = (appId: bigint) => servedApps.has(appId) || pactApps.has(appId)
  const boxMbr = new Map<string, bigint>()
  const limited = concurrencyLimit(Math.max(1, config.simulateConcurrency ?? 8))

  async function simulate(txns: algosdk.Transaction[]): Promise<algosdk.modelsv2.PendingTransactionResponse[]> {
    for (const t of txns) Reflect.deleteProperty(t, 'group')
    if (txns.length > 1) algosdk.assignGroupID(txns)
    const req = new algosdk.modelsv2.SimulateRequest({
      txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: txns.map((t) => new algosdk.SignedTransaction({ txn: t })) })],
      allowEmptySignatures: true,
      // a rekeyed sender is simulated as signed by its auth address; without it the node refuses the group
      fixSigners: true,
      allowUnnamedResources: true,
    })
    // the abort frees the slot when the node hangs: a slow node must not hold the queue for everyone
    const r = await limited(() =>
      algod
        .simulateTransactions(req)
        .do(undefined, { signal: AbortSignal.timeout(SIMULATE_TIMEOUT_MS) })
        .catch((e: unknown) => {
          const name = (e as { name?: string } | null)?.name
          throw name === 'TimeoutError' || name === 'AbortError' ? busy() : e
        }),
    )
    const g = r.txnGroups[0]!
    if (g.failureMessage) throw new Refused(why(g.failureMessage))
    return g.txnResults.map((x) => x.txnResult)
  }

  /** A readonly factory method, through simulation (no signature, no fee paid). */
  async function readonly(f: bigint, method: string, args: (bigint | string)[], sender: string): Promise<bigint> {
    const { transactions } = await algorand.newGroup().addAppCallMethodCall(await (await factoryOf(f)).params.call({ method, args, sender, staticFee: microAlgo(1_000) })).buildTransactions()
    const r = await simulate(transactions)
    const v = abiReturnU64(r[0]!)
    if (v === null) throw new Error(`${method} returned nothing`)
    return v
  }

  /** A box's minimum balance as the factory states it (holderBoxMbr, or depositBoxMbr on qwoop-factory/2), kept. */
  async function boxMbrOf(f: bigint, method: 'holderBoxMbr' | 'depositBoxMbr', sender: string): Promise<bigint> {
    const key = `${f}:${method}`
    let v = boxMbr.get(key)
    if (v === undefined) boxMbr.set(key, (v = await readonly(f, method, [], sender)))
    return v
  }
  const holderBoxMbr = (f: bigint, sender: string) => boxMbrOf(f, 'holderBoxMbr', sender)

  /** A factory's launch counter (global "n"): the id its next launch gets. */
  const launchCounter = (f: bigint): Promise<bigint> => appCounter(algod, f)

  async function boxExists(prefix: 'b' | 'd', k: LaunchRef, who: string): Promise<boolean> {
    const name = Buffer.concat([Buffer.from(prefix), algosdk.bigIntToBytes(k.launchId, 8), Buffer.from(algosdk.decodeAddress(who).publicKey)])
    try {
      await algod.getApplicationBoxByName(k.factory, name).do()
      return true
    } catch (e) {
      // only a 404 means "no box": on any other failure the group would pay the box's MBR again
      if (isNotFound(e)) return false
      throw nodeBusy()
    }
  }

  async function optedIn(who: string, asset: bigint): Promise<boolean> {
    try {
      await algod.accountAssetInformation(who, asset).do()
      return true
    } catch (e) {
      // only a 404 means "not opted in": on any other failure the group would add an opt-in the chain refuses
      if (isNotFound(e)) return false
      throw nodeBusy()
    }
  }

  /** Puts the parts into one composer: the user's transactions (fee 0, or the whole fee on the main one) and the carrier. */
  function composer() {
    return algorand.newGroup()
  }

  function note(kind: ThesisKind, thesis: string | undefined): Uint8Array | undefined {
    if (thesis === undefined || thesis.trim() === '') return undefined
    const problem = textProblem(thesis)
    if (problem !== null) throw new Refused(problem)
    const n = thesisNote(kind, thesis)
    if (parseThesis(n) === null) throw Object.assign(new Error('thesis_invalid'), { statusCode: 400 })
    return n
  }

  const fee = (v: bigint) => ({ staticFee: microAlgo(v), validityWindow: VALIDITY_ROUNDS })

  // ------------------------------------------------------------ plans, one per method

  const base = z.object({ sender: address })
  /** Whether the client says the sender signs with a Falcon account (its signatures cost more: a split must pay for them). */
  const falconOf = (body: unknown): boolean => (body as { falcon?: unknown } | null)?.falcon === true
  /** The referral code a client sends from the link the trader opened (?ref=), if any. */
  const refOf = (body: unknown): string | undefined => {
    const v = (body as { ref?: unknown } | null)?.ref
    return isRefCode(v) ? v : undefined
  }
  const launchIdField = uint
  const amount = z.coerce.bigint().min(1n).max(10n ** 15n)
  const slippage = z.coerce.number().int().min(1).max(5_000).default(100)
  const thesisField = z.string().max(1_000).optional()

  /** The launch a request names: `launchId` on the factory `factoryAppId` (by default the current one). */
  const ref = (b: { launchId: bigint; factoryAppId?: bigint | undefined }): LaunchRef => ({ factory: resolveFactory(factories, b.factoryAppId), launchId: b.launchId })

  async function launchRow(k: LaunchRef) {
    const row = await db.selectFrom('launches').select(['launch_id', 'asset_id', 'status', 'creator', 'pool_address']).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).executeTakeFirst()
    if (row === undefined) throw Object.assign(new Error('launch_not_found'), { statusCode: 404 })
    return row
  }

  const terminalFeeBps = BigInt(config.terminalFeeBps ?? DEFAULT_TERMINAL_FEE_BPS)
  const baseFeeBps = terminalFeeBps
  if (terminalFeeBps < 0n || terminalFeeBps > 100n) throw new Error('terminalFeeBps must be between 0 and 100 (1%)')
  const buybackAddr = algosdk.getApplicationAddress(config.buybackAppId).toString()
  // the treasury is read from QwoopBuyback's own state (immutable), never from configuration; until
  // it is read, or if it cannot be, the fee goes to QwoopBuyback as before
  let treasury: Promise<string | null> | null = null
  function treasuryAddr(): Promise<string | null> {
    treasury ??= algod.getApplicationByID(config.buybackAppId).do().then(treasuryOf).catch(() => {
      treasury = null
      return null
    })
    return treasury
  }
  /** The Terminal fee for this trader: the holders' rate with enough $QWOOP in the wallet and the Locker; a failed read is the full fee. */
  async function feeBpsFor(trader: string): Promise<bigint> {
    const assetId = config.qwoopAssetId
    if (assetId === undefined || terminalFeeBps <= HOLDER_FEE_BPS) return terminalFeeBps
    const held = await holderTokens(db, { lockerAppId: config.lockerAppId, assetId, owner: trader, enough: HOLDER_MIN_TOKENS }, async () =>
      BigInt((await algod.accountAssetInformation(trader, assetId).do()).assetHolding?.amount ?? 0n))
    return held >= HOLDER_MIN_TOKENS ? HOLDER_FEE_BPS : terminalFeeBps
  }
  async function terminalFeeTo(): Promise<string> {
    if (config.terminalFeeTo !== 'treasury') return buybackAddr
    return (await treasuryAddr()) ?? buybackAddr
  }

  /** Whether an account holds some of a token now (a call's author must, to be paid); a failed read is "no". */
  async function holds(addr: string, asset: bigint): Promise<boolean> {
    try {
      return BigInt((await algod.accountAssetInformation(addr, asset).do()).assetHolding?.amount ?? 0n) > 0n
    } catch {
      return false
    }
  }

  /**
   * The call whose author is paid on this swap: the one the trader's like binds (src/callRewards.ts),
   * when the share of the fee estimate is worth a payment, the author's account can take it and the
   * author holds the token now. Never stops a trade: any failure pays no author.
   */
  async function payableCall(trader: string, asset: bigint, feeEstimate: bigint): Promise<{ postId: string; author: string } | null> {
    try {
      if (authorShareOf(feeEstimate) < REF_MIN_MICRO) return null
      const call = await boundCall(db, trader, asset)
      if (call === null) return null
      if ((await balanceOf(call.author)) < 100_000n) return null
      return (await holds(call.author, asset)) ? call : null
    } catch {
      return null
    }
  }

  /** An account's ALGO, kept a minute (a referrer's balance decides whether its share is paid). */
  const balances = new Map<string, { amount: bigint; at: number }>()
  async function balanceOf(addr: string): Promise<bigint> {
    const hit = balances.get(addr)
    if (hit !== undefined && Date.now() - hit.at < 60_000) return hit.amount
    let amount = 0n
    try {
      amount = BigInt((await algod.accountInformation(addr).do()).amount)
    } catch {
      amount = 0n
    }
    if (balances.size > 5_000) balances.clear()
    balances.set(addr, { amount, at: Date.now() })
    return amount
  }

  /**
   * The token's canonical Tinyman v2 ASA/ALGO pool and its reserves now, or null when there is none.
   * A node that cannot be read is an error, not "no pool": the trade must not fall back to Pact on a
   * failed read.
   */
  async function tinymanNow(asset: bigint): Promise<TinymanNow | null> {
    const pool = algorand.account.logicsig(poolProgram(config.tinymanAppId, asset)).addr.toString()
    let ls
    try {
      ls = await algod.accountApplicationInformation(pool, config.tinymanAppId).do()
    } catch (e) {
      if (isNotFound(e) || /404|not opted|does not exist|not found/i.test((e as Error).message)) return null
      throw e
    }
    const s = decodeTinymanPoolState(ls.appLocalState?.keyValue)
    const algo = s.reserveAlgo ?? 0n
    const token = s.reserveAsset ?? 0n
    // the pool's own fee: Tinyman's fee setter can move it anywhere from 0.01% to 1% (30 bps at bootstrap)
    return algo > 0n && token > 0n ? { pool, algo, token, feeBps: s.feeBps ?? TINYMAN_DEFAULT_FEE_BPS } : null
  }

  /** A Pact pool app as it is on chain now (its checks and fresh reserves), or null when it is not one the Terminal trades on. */
  async function pactPoolNow(app: bigint): Promise<PactPool | null> {
    if (pact === null) return null
    try {
      const p = (await algod.getApplicationByID(app).do()).params
      if (p === undefined) return null
      const state = (p.globalState ?? []).map((kv) => ({ key: Buffer.from(kv.key).toString(), ...(kv.value.type === 2 ? { uint: BigInt(kv.value.uint) } : {}) }))
      const r = pactPoolOf(app, p.creator.toString(), state, pact)
      return 'pool' in r ? r.pool : null
    } catch (e) {
      // a pool app that is gone is not a venue; any other node error fails the quote, so a pool
      // that could not be read is never silently left out of the comparison
      if (isNotFound(e)) return null
      throw e
    }
  }

  /**
   * The token's Pact pools the Terminal has seen trade (market_pools), ALL of them, each read again
   * on chain: the reserves used are the ones read now. None is left out by its size, so a pool
   * someone opens (with a lot of ALGO or a bad price) cannot push the real one out of bestVenue.
   * Past MAX_PACT_POOLS the Terminal leaves Pact out for this token and trades on its canonical
   * Tinyman v2 pool only (or refuses when there is none).
   */
  async function pactPoolsFor(asset: bigint): Promise<PactPool[]> {
    if (pact === null) return []
    const ids = await pactPoolIds(db, asset)
    if (ids === null) {
      app.log.warn({ asset: asset.toString() }, `more than ${MAX_PACT_POOLS} Pact pools: Pact left out of this token's venue`)
      return []
    }
    const pools = await Promise.all(ids.map((id) => pactPoolNow(id)))
    return pools.filter((p): p is PactPool => p !== null && p.asset === asset && p.reserveAlgo > 0n && p.reserveAsset > 0n)
  }

  /**
   * The venue of a Terminal trade: of the token's canonical Tinyman v2 pool and its Pact pools, the
   * one that gives the most for this trade, from reserves read on chain now. Anyone can open a pool,
   * so a pool's existence says nothing: one with under MIN_POOL_ALGO_MICRO, or where this trade alone
   * moves the price more than MAX_PRICE_IMPACT_BPS, is refused (the browser's guard checks the same).
   */
  async function marketVenue(asset: bigint, side: 'buy' | 'sell', amountIn: bigint): Promise<Venue> {
    const tm = await tinymanNow(asset)
    const pactPools = await pactPoolsFor(asset)
    const best = bestVenue(tm, pactPools, pact?.vaultAddress ?? null, side === 'buy', amountIn)
    if (best.pact) pactApps.add(best.pact.app)
    const v: Venue = best.pact ? { pool: best.pool, pact: best.pact } : { pool: best.pool, reserves: { algo: best.algo, token: best.token } }
    // routing v2 (a): both venues are there and deep enough, so poolSwap may split the trade between them
    // (it decides on the exact amount that reaches the pools, once the Terminal fee is known)
    const deepPact = pact !== null ? pactPools.filter((p) => p.reserveAlgo >= MIN_POOL_ALGO_MICRO) : []
    if (tm !== null && tm.algo >= MIN_POOL_ALGO_MICRO && deepPact.length > 0) {
      v.splitWith = { tinyman: tm, pactPools: deepPact }
    }
    return v
  }

  /**
   * A graduated launch's buy or sell from its own page: the same Tinyman v2 pool as ever, under the
   * Terminal's floor and price-impact cap (marketVenue), so a pool drained after graduation is not
   * traded blind from the launch page either.
   */
  async function graduatedPool(asset: bigint, side: 'buy' | 'sell', amountIn: bigint): Promise<{ pool: string; reserves: Reserves }> {
    const t = await tinymanNow(asset)
    if (t === null) throw new Refused('This token has no Tinyman v2 pool with ALGO.')
    if (t.algo < MIN_POOL_ALGO_MICRO) throw new Refused(`This token's pool holds under ${MIN_POOL_ALGO_MICRO / 1_000_000n} ALGO: too thin to trade safely here.`)
    const out = tinymanOut(t, side === 'buy', amountIn)
    if (out === 0n || priceImpactBps({ ...t, out }, side === 'buy', amountIn) > MAX_PRICE_IMPACT_BPS)
      throw new Refused(`This trade alone would move the price more than ${Number(MAX_PRICE_IMPACT_BPS) / 100}%: try a smaller amount.`)
    return { pool: t.pool, reserves: { algo: t.algo, token: t.token } }
  }

  /** Why the reserve watch holds buys into this Tinyman pool now (a pool alert, or a Tinyman-wide alarm), or null. */
  async function buyHeld(pool: string): Promise<string | null> {
    if (await tinymanAlarm(db)) return 'Buys into Tinyman pools are paused: the reserve watch saw several pools lose value in the last hour. Selling still works.'
    const alert = await poolAlert(db, pool)
    if (alert !== null) return `Buys into this pool are paused: the value behind each of its pool shares fell ${(alert.dropBps / 100).toFixed(1)}% on ${new Date(alert.at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC without a matching withdrawal. Selling still works.`
    return null
  }

  /**
   * A swap on the token's Tinyman v2 pool: [opt-in,] payment or transfer to the pool, the swap
   * (fixed input, minimum output), then the Terminal fee, then the sponsor's carrier. A buy pays the
   * fee out of the ALGO given (the pool gets the rest); a sell pays it on the ALGO out the simulation
   * gave, from the ALGO the swap has just paid (at least half of that: minOutTooLow). Out of
   * that fee, the trader's referrers get their shares right after it (src/referrals.ts).
   *
   * With `pactPool`, the same group on Pact V2: the deposit goes to Pact's vault (`pool` is then the
   * vault's address) and the call to the pool app, swap(txn,uint64)uint64 with the minimum out. The
   * reserve watch reads Tinyman pools only, so it does not stop a Pact buy.
   *
   * With `venue.splitWith` (routing v2 (a), a Terminal trade of a token with both a deep Tinyman v2
   * pool and deep Pact pools), the trade is split between the Tinyman pool and one Pact pool when that
   * pays more than the chosen pool alone (splitVenue, on the exact amount that reaches the pools):
   * [opt-in,] deposit to the Tinyman pool, the Tinyman swap, deposit to Pact's vault, the Pact swap,
   * each swap with its own minimum out (`legMins`), then the one Terminal fee payment and its shares,
   * as on one pool (a buy: 1% of the ALGO given; a sell: 1% of both legs' ALGO out together). No split
   * into a Tinyman pool the reserve watch holds buys on: the trade then stays on the chosen pool.
   */
  async function poolSwap(sender: string, asset: bigint, side: 'buy' | 'sell', amountIn: bigint, n: Uint8Array | undefined, venue?: { pool: string; reserves?: Reserves; splitWith?: Venue['splitWith'] }, refCode?: string, pactPool?: PactPool, falcon = false): Promise<Compose> {
    const pool = venue?.pool ?? algorand.account.logicsig(poolProgram(config.tinymanAppId, asset)).addr.toString()
    // the reserve watch: no buy into a pool that lost value, nor into any pool during a Tinyman-wide alarm
    // (a split's Tinyman leg is a buy into the Tinyman pool too: held, the trade stays on its chosen pool)
    const splitWith = venue?.splitWith
    const held = side === 'buy' && (pactPool === undefined || splitWith !== undefined) ? await buyHeld(splitWith?.tinyman.pool ?? pool) : null
    if (held !== null && pactPool === undefined) throw new Refused(held)
    const needsOptIn = side === 'buy' && !(await optedIn(sender, asset))
    // fixed before building, like everything the fee pays: both passes hold the same transactions
    const terminalFeeBps = await feeBpsFor(sender)
    const feeDiscount = terminalFeeBps < baseFeeBps
    const buyFee = side === 'buy' ? (amountIn * terminalFeeBps) / 10_000n : 0n
    if (side === 'buy' && amountIn - buyFee <= 0n) throw new Refused('This amount buys nothing after fees.')
    // routing v2 (a): two legs only when they pay more than the chosen pool, on what reaches the pools
    const twoLegs = splitWith !== undefined && held === null && pact !== null ? splitVenue(splitWith.tinyman, splitWith.pactPools, side === 'buy', amountIn - buyFee, SPLIT_EXTRA_FEE_MICRO + (falcon ? SPLIT_FALCON_EXTRA_MICRO : 0n)) : null
    if (twoLegs !== null) pactApps.add(twoLegs.pact.app)
    // the referral levels are fixed before building: both passes must hold the same transactions
    const chain = terminalFeeBps > 0n ? await chainFor(db, sender, refCode) : { levels: [], pending: null }
    // a rough ALGO out for a sell (only to decide which referral levels to pay), from the reserves the venue check just read
    const sellOut = () => (twoLegs !== null ? twoLegs.out : pactPool !== undefined ? pactSwapOut(pactPool, false, amountIn) : venue?.reserves !== undefined ? roughSellOut(venue.reserves, amountIn) : 0n)
    const feeEstimate = side === 'buy' || terminalFeeBps === 0n ? buyFee : (sellOut() * terminalFeeBps) / 10_000n
    const refs = chain.levels.length > 0 ? await payableLevels(chain, feeEstimate, balanceOf) : []
    const refPending = refs.some((x) => x.level === 1) ? chain.pending : null
    // who else the fee pays is fixed before building too: the liked call's author, the treasury
    const call = terminalFeeBps > 0n ? await payableCall(sender, asset, feeEstimate) : null
    const treasuryTo = terminalFeeBps > 0n ? await treasuryAddr() : null
    return async ({ minOut, out, mainFee, carrier, legMins }) => {
      const g = composer()
      if (needsOptIn) g.addAssetOptIn({ sender, assetId: asset, ...fee(0n) })
      if (twoLegs !== null && pact !== null) {
        addSplitLegs(g, { sender, asset, buy: side === 'buy', tinymanApp: config.tinymanAppId, pact, split: twoLegs, legMins: legMins ?? [0n, 0n], note: n ?? utf8('qwoop/swap'), mainFee })
      } else {
        if (side === 'buy') g.addPayment({ sender, receiver: pool, amount: microAlgo(amountIn - buyFee), ...fee(0n) })
        else g.addAssetTransfer({ sender, receiver: pool, assetId: asset, amount: amountIn, ...fee(0n) })
        if (pactPool !== undefined && pact !== null) {
          // the vault's boxes of the pair, by asset id (ALGO's is 0)
          g.addAppCall({
            sender,
            appId: pactPool.app,
            args: [PACT_SWAP_SELECTOR, algosdk.bigIntToBytes(minOut > 0n ? minOut : 1n, 8)],
            appReferences: [pact.vault],
            assetReferences: [asset],
            boxReferences: [
              { appId: pact.vault, name: algosdk.bigIntToBytes(0n, 8) },
              { appId: pact.vault, name: algosdk.bigIntToBytes(asset, 8) },
            ],
            note: n ?? utf8('qwoop/swap'),
            ...fee(mainFee),
          })
        } else
          g.addAppCall({
            sender,
            appId: config.tinymanAppId,
            args: [utf8('swap'), utf8('fixed-input'), algosdk.bigIntToBytes(minOut > 0n ? minOut : 1n, 8)],
            accountReferences: [pool],
            assetReferences: [asset, 0n],
            note: n ?? utf8('qwoop/swap'),
            ...fee(mainFee),
          })
      }
      // always there when the fee is on, so both passes have the same transactions (a sell's fee is
      // 0 in the first pass, before the output is known); a sell's fee is on the ALGO out the first
      // pass simulated, not on the minimum out: a wide slippage must not shrink it (sellFeeBase)
      const terminalFee = side === 'buy' ? buyFee : (sellFeeBase(minOut, out ?? null) * terminalFeeBps) / 10_000n
      const split = splitTerminalFee(terminalFee, { refLevels: refs.map((x) => x.level), author: call !== null, treasury: treasuryTo !== null })
      const shares = refs.map((x, i) => ({ ...x, amount: split.refs[i]! }))
      const authorAmt = split.author
      const treasuryAmt = split.treasury
      const feeRest = split.buyback
      if (terminalFeeBps > 0n) {
        // with QWOOP_TERMINAL_FEE_TO=treasury the rest goes to the treasury too: one payment, not two
        // (two equal payments with the same note are the same transaction, which the chain refuses)
        const restTo = await terminalFeeTo()
        const merged = treasuryTo !== null && restTo === treasuryTo
        g.addPayment({ sender, receiver: restTo, amount: microAlgo(merged ? feeRest + treasuryAmt : feeRest), note: utf8('qwoop/terminal-fee'), ...fee(0n) })
        if (treasuryTo !== null && !merged) g.addPayment({ sender, receiver: treasuryTo, amount: microAlgo(treasuryAmt), note: utf8('qwoop/terminal-fee'), ...fee(0n) })
      }
      for (const x of shares) g.addPayment({ sender, receiver: x.address, amount: microAlgo(x.amount), note: utf8(refNote(x.level)), ...fee(0n) })
      if (call !== null) g.addPayment({ sender, receiver: call.author, amount: microAlgo(authorAmt), note: utf8(callNote(call.postId)), ...fee(0n) })
      if (carrier) g.addPayment({ sender: carrier.sender, receiver: carrier.sender, amount: microAlgo(0), ...fee(carrier.fee) })
      const { transactions } = await g.buildTransactions()
      const mainIdx = needsOptIn ? 2 : 1
      // a split: each leg's output is read from its own swap (Tinyman pays it in an inner transaction, Pact
      // returns it); the legs in legMins' order, Tinyman then Pact (the Pact swap is mainIdx, addSplitLegs)
      const legs = twoLegs !== null ? { legs: [{ idx: mainIdx + 2, read: swapOutput }, { idx: mainIdx, read: abiReturnU64 }], route: { tinymanIn: twoLegs.tinymanIn, pactIn: twoLegs.pactIn } } : {}
      return { txns: transactions, mainIdx, terminalFee, refPending, ...legs, ...(feeDiscount ? { feeDiscount } : {}), ...(call !== null ? { callAuthor: call.author, callAuthorFee: authorAmt } : {}) }
    }
  }

  /** A factory method call with an optional payment before it and opt-in before that. */
  function factoryCall(o: { factory: bigint; sender: string; method: string; args: (b: { minOut: bigint; pay?: algosdk.Transaction }) => unknown[]; pay?: bigint; optInAsset?: bigint; note?: Uint8Array | undefined; boxReferences?: { appId: bigint; name: Uint8Array }[] }): Compose {
    return async ({ minOut, mainFee, carrier }) => {
      const g = composer()
      let mainIdx = 0
      if (o.optInAsset !== undefined) {
        g.addAssetOptIn({ sender: o.sender, assetId: o.optInAsset, ...fee(0n) })
        mainIdx++
      }
      let pay: algosdk.Transaction | undefined
      if (o.pay !== undefined) {
        pay = await algorand.createTransaction.payment({ sender: o.sender, receiver: (await factoryOf(o.factory)).appAddress, amount: microAlgo(o.pay), ...fee(0n) })
        mainIdx++
      }
      g.addAppCallMethodCall(await (await factoryOf(o.factory)).params.call({ method: o.method, args: o.args({ minOut, ...(pay ? { pay } : {}) }) as never, sender: o.sender, ...fee(mainFee), ...(o.note ? { note: o.note } : {}), ...(o.boxReferences ? { boxReferences: o.boxReferences } : {}) }))
      if (carrier) g.addPayment({ sender: carrier.sender, receiver: carrier.sender, amount: microAlgo(0), ...fee(carrier.fee) })
      const { transactions } = await g.buildTransactions()
      return { txns: transactions, mainIdx }
    }
  }

  // QwoopLocker's lock / withdrawLock / extendLock (src/locker.ts); off until QWOOP_LOCKER_APP_ID is set
  const locker = config.lockerAppId !== undefined ? lockerPlanner({ algorand, appId: config.lockerAppId, refuse: (m) => new Refused(m), fee }) : null
  // QwoopOrders' placeOrder / cancelOrder (src/orders.ts); off until QWOOP_ORDERS_APP_ID is set. A limit
  // buy is held by the reserve watch like a Terminal buy (the keeper would not fill it there either)
  const orders =
    config.ordersAppId !== undefined
      ? ordersPlanner({
          algorand,
          appId: config.ordersAppId,
          refuse: (m) => new Refused(m),
          fee,
          pool: tinymanNow,
          buyHeld: (asset) => buyHeld(algorand.account.logicsig(poolProgram(config.tinymanAppId, asset)).addr.toString()),
        })
      : null

  async function plan(method: TxMethod, body: unknown): Promise<Plan> {
    if (isLockerMethod(method)) {
      if (locker === null) throw Object.assign(new Error('locker_disabled'), { statusCode: 404 })
      return locker.plan(method, body)
    }
    if (isOrdersMethod(method)) {
      if (orders === null) throw Object.assign(new Error('orders_disabled'), { statusCode: 404 })
      return orders.plan(method, body)
    }
    switch (method) {
      case 'deposit': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField, amount, thesis: thesisField }).parse(body)
        const k = ref(b)
        await launchRow(k)
        // a wallet's first deposit pays its deposit box: the size of a balance box on 1.1, a bigger
        // one on qwoop-factory/2 (deposit, released, opened)
        const vesting = (await kindOf(k.factory)).vesting
        const extra = (await boxExists('d', k, b.sender)) ? 0n : await boxMbrOf(k.factory, vesting ? 'depositBoxMbr' : 'holderBoxMbr', b.sender)
        return {
          compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'deposit', pay: b.amount + extra, args: ({ pay }) => [pay, b.launchId], note: note('window', b.thesis) }),
          trade: () => b.amount,
          slippage: false,
          output: abiReturnU64,
          launch: k,
        }
      }
      case 'buy': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField, algoIn: amount, slippageBps: slippage, minOut: u64.optional(), thesis: thesisField }).parse(body)
        const k = ref(b)
        const l = await launchRow(k)
        const n = note('buy', b.thesis)
        if (l.status === 'graduated') return { compose: await poolSwap(b.sender, l.asset_id, 'buy', b.algoIn, n, await graduatedPool(l.asset_id, 'buy', b.algoIn), refOf(body)), trade: () => b.algoIn, slippage: true, output: swapOutput, launch: k }
        // a closed but unsettled window still reads 'window' here: the contract settles it on this
        // trade, or refuses ("window open: use deposit", "curve complete") in the simulation
        const hasBalance = await boxExists('b', k, b.sender)
        // on 1.1 a depositor's deposit box becomes the balance box (no new box to pay); on
        // qwoop-factory/2 the share keeps vesting in the deposit box and the balance gets its own box,
        // paid out of the payment: leaving it out would buy less than the quote and fail minTokensOut
        const vesting = (await kindOf(k.factory)).vesting
        const depositBecomesBalance = !vesting && !hasBalance && b.sender !== l.creator && (await boxExists('d', k, b.sender))
        const extra = hasBalance || depositBecomesBalance ? 0n : await holderBoxMbr(k.factory, b.sender)
        return {
          compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'buy', pay: b.algoIn + extra, args: ({ pay, minOut }) => [pay, b.launchId, minOut], note: n }),
          trade: () => b.algoIn,
          slippage: true,
          output: abiReturnU64,
          launch: k,
        }
      }
      case 'sell': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField, tokensIn: amount, slippageBps: slippage, minOut: u64.optional(), thesis: thesisField }).parse(body)
        const k = ref(b)
        const l = await launchRow(k)
        const n = note('exit', b.thesis)
        if (l.status === 'graduated') return { compose: await poolSwap(b.sender, l.asset_id, 'sell', b.tokensIn, n, await graduatedPool(l.asset_id, 'sell', b.tokensIn), refOf(body)), trade: (out) => out, slippage: true, poolSell: true, output: swapOutput, launch: k }
        // a closed but unsettled window still reads 'window' here: the contract settles it on this
        // trade, or refuses ("window open: use deposit", "curve complete") in the simulation
        return {
          compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'sell', args: ({ minOut }) => [b.launchId, b.tokensIn, minOut], note: n }),
          trade: (out) => out,
          slippage: true,
          output: abiReturnU64,
          launch: k,
        }
      }
      case 'claimWindow': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField }).parse(body)
        const k = ref(b)
        await launchRow(k)
        const held = windowClaimHold(k.factory, k.launchId)
        if (held !== null) throw new Refused(heldWords(held))
        return { compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'claimWindow', args: () => [b.launchId, b.sender] }), trade: () => null, slippage: false, output: abiReturnU64, launch: k }
      }
      case 'claimTokens': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField }).parse(body)
        const k = ref(b)
        const l = await launchRow(k)
        // claimTokens also pays out an unclaimed Window share: held the same way while that share waits
        const held = windowClaimHold(k.factory, k.launchId)
        if (held !== null && (await boxExists('d', k, b.sender))) throw new Refused(heldWords(held))
        const optIn = (await optedIn(b.sender, l.asset_id)) ? undefined : l.asset_id
        return { compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'claimTokens', args: () => [b.launchId, b.sender], ...(optIn !== undefined ? { optInAsset: optIn } : {}) }), trade: () => null, slippage: false, output: abiReturnU64, launch: k }
      }
      case 'claimCreatorFees': {
        const b = base.extend({ launchId: launchIdField, factoryAppId: factoryField }).parse(body)
        const k = ref(b)
        const l = await launchRow(k)
        // the contract lets anyone push the creator's fees to the creator; through Qwoop (and on the
        // sponsor's money) only the creator asks for them
        if (l.creator !== b.sender) throw new Refused('Only the creator collects the creator fees.')
        return { compose: factoryCall({ factory: k.factory, sender: b.sender, method: 'claimCreatorFees', args: () => [b.launchId] }), trade: () => null, slippage: false, output: abiReturnU64, launch: k }
      }
      case 'claimRewards': {
        const b = base.parse(body)
        if (rewards === undefined || rewardsApps.size === 0) throw Object.assign(new Error('rewards_disabled'), { statusCode: 404 })
        // one claim per rewards app that owes the sender something (each factory pays its own app)
        const claims = (await rewards.claimArgs(b.sender)).filter((c) => rewardsApps.has(c.appId))
        if (claims.length === 0) throw new Refused('Nothing to claim yet.')
        // anyone may send a claim and the ALGO goes only to the account in it: here, the sender's own.
        // The first call carries the group's whole fee (the others pay 0); its return is the result
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = composer()
          for (const [i, c] of claims.entries()) {
            g.addAppCallMethodCall(await rewardsApps.get(c.appId)!.params.call({ method: 'claim', args: [b.sender, c.args.total, c.args.proof], sender: b.sender, ...fee(i === 0 ? mainFee : 0n) }))
          }
          if (carrier) g.addPayment({ sender: carrier.sender, receiver: carrier.sender, amount: microAlgo(0), ...fee(carrier.fee) })
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: 0 }
        }
        const claim = claims.reduce((s, c) => s + c.args.payout, 0n)
        return { compose, trade: () => null, claim, slippage: false, output: abiReturnU64, launch: null }
      }
      case 'marketBuy': {
        // any token with a Tinyman v2 ASA/ALGO pool, launched on Qwoop or anywhere else
        const b = base.extend({ assetId: assetIdField, algoIn: amount, slippageBps: slippage, minOut: u64.optional() }).parse(body)
        const v = await marketVenue(b.assetId, 'buy', b.algoIn)
        return { compose: await poolSwap(b.sender, b.assetId, 'buy', b.algoIn, utf8('qwoop/terminal'), v, refOf(body), v.pact, falconOf(body)), trade: () => b.algoIn, slippage: true, output: v.pact ? abiReturnU64 : swapOutput, launch: null }
      }
      case 'marketSell': {
        const b = base.extend({ assetId: assetIdField, tokensIn: u64, slippageBps: slippage, minOut: u64.optional() }).parse(body)
        const v = await marketVenue(b.assetId, 'sell', b.tokensIn)
        return { compose: await poolSwap(b.sender, b.assetId, 'sell', b.tokensIn, utf8('qwoop/terminal'), v, refOf(body), v.pact, falconOf(body)), trade: (out) => out, slippage: true, poolSell: true, output: v.pact ? abiReturnU64 : swapOutput, launch: null }
      }
      case 'launch': {
        // a page from before the rename would otherwise launch without the first buy it shows
        if ((body as { creatorDeposit?: unknown } | null)?.creatorDeposit !== undefined) throw new Refused('Reload the page: the launch form has changed since you opened it.')
        const b = base
          .extend({
            name: z.string().trim().min(1).max(32),
            unitName: z.string().trim().min(1).max(8).regex(/^[A-Za-z0-9$]+$/, 'letters and digits'),
            url: z.string().max(96).regex(/^(ipfs:\/\/|https:\/\/)/, 'ipfs:// or https://'),
            metadataHash: z.string().refine((s) => Buffer.from(s, 'base64').length === 32, '32 bytes, base64'),
            // the creator's first buy in microAlgo, gross (0: none): it executes in the launch call,
            // before the window, from the start price; the contract allows 0.1 ALGO up to the window
            // wallet cap (2% of the supply) and refuses the rest ('buy below minimum', 'creator buy cap')
            creatorBuy: z.coerce.bigint().min(0n).max(10n ** 13n).default(0n),
            thesis: thesisField,
            // the website and socials, saved on the token when the launch confirms (no extra signature:
            // the confirmed launch, signed by the creator, is the proof)
            links: linksBody.optional(),
          })
          .parse(body)
        // the ASA fields are limited in bytes, and a hidden character can make a name show as another
        const problem = launchFieldProblem(b)
        if (problem !== null) throw new Refused(problem)
        const cleaned = b.links !== undefined ? cleanLinks(b.links) : null
        if (cleaned !== null && 'error' in cleaned) throw new Refused(cleaned.message)
        const links = cleaned !== null && Object.values(cleaned.set).some((v) => v !== null) ? cleaned.set : null
        // New launches go to the current factory. A first buy runs the curve quote inside the launch,
        // whose op-up call is paid from the group's fee credit: it shows up as an inner transaction
        // in the first simulation, so the fee below (one min fee per transaction) already counts it.
        const cost = await readonly(current, 'launchCost', [b.creatorBuy], b.sender)
        const hash = new Uint8Array(Buffer.from(b.metadataHash, 'base64'))
        // the launch writes the curve box of the id the factory is at when it lands: name this one and
        // the next ones, so other launches confirmed while the creator signs do not break the group
        const n = await launchCounter(current)
        const boxReferences = Array.from({ length: LAUNCH_BOX_REFS }, (_, k) => ({ appId: current, name: curveBoxName(n + BigInt(k)) }))
        return {
          compose: factoryCall({ factory: current, sender: b.sender, method: 'launch', pay: cost, args: ({ pay }) => [pay, b.name, b.unitName, b.url, hash, b.creatorBuy], note: note('launch', b.thesis), boxReferences }),
          trade: () => null,
          slippage: false,
          output: abiReturnU64,
          launch: null,
          links,
        }
      }
    }
  }

  const PAUSED = 'Qwoop is paused for a moment. Your tokens and ALGO stay in the contracts, and you can still sell on chain.'
  const fail = (reply: FastifyReply, code: number, error: string, message?: string) => reply.code(code).send({ error, ...(message ? { message } : {}) })

  // ------------------------------------------------------------ routes

  /**
   * GET /v1/tx/quote?assetId=&side=buy|sell&amount=  What a Terminal trade of any token with an ALGO
   * pool would give now (amount: microAlgo for a buy, base units for a sell), read only, no sender:
   * the pools read on chain now, the base Terminal fee, the venue or split the trade would take
   * (terminalQuote). An estimate: the wallet shows the exact amount when the trade is built. Each one
   * reads the node (the Tinyman pool and the token's Pact pools), so 20 a minute per client and
   * the same question answered from memory for 3 seconds.
   */
  const estimates = new Map<string, { at: number; body: Record<string, unknown> }>()
  app.get('/quote', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ assetId: assetIdField, side: z.enum(['buy', 'sell']), amount: u64.refine((v) => v > 0n, 'amount must be positive') }).parse(req.query)
    const key = `${q.assetId}:${q.side}:${q.amount}`
    const hit = estimates.get(key)
    reply.header('cache-control', 'no-store')
    if (hit !== undefined && Date.now() - hit.at < 3_000) return hit.body
    try {
      const [tm, pactPools] = await Promise.all([tinymanNow(q.assetId), pactPoolsFor(q.assetId)])
      const held = q.side === 'buy' && tm !== null ? (await buyHeld(tm.pool)) !== null : false
      const r = terminalQuote(tm, pactPools, pact?.vaultAddress ?? null, q.side === 'buy', q.amount, baseFeeBps, held)
      const body = {
        assetId: q.assetId,
        side: r.side,
        amountIn: r.amountIn,
        out: r.out,
        terminalFee: r.terminalFee,
        terminalFeeBps: baseFeeBps,
        venue: r.venue,
        split: r.split,
        priceImpactBps: r.priceImpactBps,
        tinymanBuysPaused: held,
        exact: false,
        note: 'Estimate from the pools as read now, at the base Terminal fee; the wallet shows the exact amount when the trade is built.',
      }
      if (estimates.size > 2_000) estimates.clear()
      estimates.set(key, { at: Date.now(), body })
      return body
    } catch (e) {
      if (e instanceof Refused) return fail(reply, 422, 'refused', e.message)
      throw e
    }
  })

  app.post('/submit', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ quoteId: z.string().uuid(), signed: z.array(z.string().min(10).max(20_000)).min(1).max(16) }).parse(req.body)
    const q = quotes.get(body.quoteId)
    if (q === undefined || q.expiresAt < Date.now()) return fail(reply, 410, 'quote_expired', 'Build the transaction again.')
    // a group built just before a pause is not sent either
    if (config.pause?.methods.has(q.method)) return fail(reply, 503, 'paused', PAUSED)
    if (body.signed.length !== q.userIdx.length) return fail(reply, 400, 'signed_count_mismatch')

    const blobs: Uint8Array[] = new Array(q.txns.length)
    let mainSigned: algosdk.SignedTransaction | undefined
    for (let k = 0; k < q.userIdx.length; k++) {
      const i = q.userIdx[k]!
      let stxn: algosdk.SignedTransaction
      try {
        stxn = algosdk.decodeSignedTransaction(Buffer.from(body.signed[k]!, 'base64'))
      } catch {
        return fail(reply, 400, 'signed_txn_invalid')
      }
      // the wallet signed exactly what we built: nothing added, removed or changed (a Falcon wallet's own fee raise aside)
      const ownRaise = signedAsBuilt(stxn, q.unsigned[i]!)
      if (ownRaise === null) return fail(reply, 400, 'signed_txn_mismatch')
      const bad = checkSignature(stxn, q, ownRaise)
      if (bad !== null) return fail(reply, bad.status, bad.error, bad.message)
      blobs[i] = algosdk.encodeMsgpack(stxn)
      if (i === q.mainIdx) mainSigned = stxn
    }
    // one use per quote, even under two concurrent submits
    if (!quotes.delete(q.id)) return fail(reply, 410, 'quote_expired')

    let reservedDay: string | null = null
    if (q.carrierIdx !== null) {
      if (!sponsor) return fail(reply, 503, 'sponsor_unavailable')
      reservedDay = await sponsor.reserve(q.address, q.ipHash, q.feeMicro, q.nonTrade)
      if (reservedDay === null) return fail(reply, 409, 'sponsor_limit', 'The free fee limit was reached since this quote. Build it again: you will pay the ~0.003 ALGO fee yourself.')
      try {
        blobs[q.carrierIdx] = sponsor.sign(q.txns[q.carrierIdx]!)
        // the record of a sponsored group starts here, once its signatures matched and the sponsor reserved
        // its fee: a quote nobody signs costs no row (they were written at build time before 16 Dec)
        await db.insertInto('sponsor_requests').values({ quote_id: q.id, address: q.address, ip_hash: q.ipHash, method: q.method, fee_micro: q.feeMicro, state: 'signed' }).execute()
      } catch (e) {
        await sponsor.release(q.address, q.ipHash, q.feeMicro, reservedDay, q.nonTrade)
        throw e
      }
    }

    // the id of what was signed and sent: a Falcon wallet may have raised a lone transaction's fee
    const txid = sentTxid(q.txns[q.mainIdx]!, mainSigned)
    try {
      await algod.sendRawTransaction(blobs).do()
    } catch (e) {
      // only a clear refusal from the node frees the slot: after a timeout the group may have landed
      const status = algodStatus(e)
      const refused = status !== undefined && status >= 400 && status < 500
      if (reservedDay !== null && sponsor && refused) await sponsor.release(q.address, q.ipHash, q.feeMicro, reservedDay, q.nonTrade)
      if (!refused) {
        await markRequest(q, 'sent', txid)
        settleLater(q, txid)
        return reply.code(202).send({ txid, state: 'sent' })
      }
      await markRequest(q, 'rejected', null)
      const text = (e as { response?: { body?: { message?: string } } }).response?.body?.message ?? (e as Error).message
      // more tokens launched while the creator signed than the group names boxes for
      if (/invalid Box reference/i.test(text)) return q.method === 'launch' ? fail(reply, 409, 'launch_raced', LAUNCH_RACED) : fail(reply, 409, 'chain_moved', CHAIN_MOVED)
      return fail(reply, 422, 'rejected', why(text, q.method))
    }
    await markRequest(q, 'sent', txid)

    let confirmed: algosdk.modelsv2.PendingTransactionResponse
    try {
      confirmed = await algosdk.waitForConfirmation(algod, txid, Number(VALIDITY_ROUNDS))
    } catch {
      // sent, not seen yet: the client follows the txid; the indexer will pick it up if it lands, and
      // the API's own rows (referrals, call payouts, links) are written when it does (settleLater)
      settleLater(q, txid)
      return reply.code(202).send({ txid, state: 'sent' })
    }
    const events = await settle(q, txid, confirmed, false)
    let result = SWAP_METHODS.has(q.method) ? (abiReturnU64(confirmed) ?? swapOutput(confirmed)) : abiReturnU64(confirmed)
    if (q.legIdx !== undefined && result !== null) result = await splitResult(q, result)
    if (q.launch !== null) app.hub.fast(q.launch, { txid, round: confirmed.confirmedRound, method: q.method, sender: q.address, events })
    return { txid, state: 'confirmed', round: confirmed.confirmedRound, result, sponsored: q.carrierIdx !== null, events }
  })

  /**
   * A split trade's output: the main leg's (already read) and the other legs', each read from the
   * node; null when one cannot be read (the trade landed either way: the group is atomic).
   */
  async function splitResult(q: Quote, mainOut: bigint): Promise<bigint | null> {
    let total = mainOut
    for (const i of q.legIdx ?? []) {
      if (i === q.mainIdx) continue
      try {
        const r = await algod.pendingTransactionInformation(q.txns[i]!.txID()).do()
        const o = abiReturnU64(r) ?? swapOutput(r)
        if (o === null) return null
        total += o
      } catch {
        return null
      }
    }
    return total
  }

  /** A confirmed group: its sponsor record, the order lists, and the API's own rows (src/confirmation.ts). */
  async function settle(q: Quote, txid: string, confirmed: algosdk.modelsv2.PendingTransactionResponse, late: boolean) {
    await markRequest(q, 'confirmed', txid)
    // an order placed or cancelled here shows in the order lists at once
    if (isOrdersMethod(q.method)) orders?.reader.invalidate()
    const log = (e: unknown, what: string) => app.log.warn({ err: e, txid, late }, what)
    return recordConfirmation(db, { address: q.address, refPending: q.refPending, txns: q.txns, links: q.links, asset: tradedAsset(q.txns) }, txid, confirmed, { late, log })
  }

  // groups sent but not seen confirmed by the route: followed in the background, then settled the same way
  const late = new LateConfirmations({
    // the validity window (20 rounds) and a margin: past it the group can no longer land
    wait: (txid) => algosdk.waitForConfirmation(algod, txid, Number(VALIDITY_ROUNDS) + 5),
    log: (e, what) => app.log.warn({ err: e }, what),
  })
  app.addHook('onClose', async () => late.close())
  const settleLater = (q: Quote, txid: string) => late.follow(txid, (confirmed) => settle(q, txid, confirmed, true))

  async function markRequest(q: Quote, state: 'sent' | 'confirmed' | 'rejected', txid: string | null): Promise<void> {
    if (q.carrierIdx === null) return
    await db.updateTable('sponsor_requests').set({ state, ...(txid ? { txid } : {}) }).where('quote_id', '=', q.id).execute()
  }

  // a build holds a simulation slot from its first node call to its last: one IP may run MAX_BUILDS_PER_IP
  // at once, taken before the first await (so its own parallel requests cannot all get in) and freed in finally
  const building = perKeyLimit(MAX_BUILDS_PER_IP)
  app.post('/:method', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const key = ipGroup(req.clientIp)
    if (!building.take(key)) return fail(reply, 429, 'rate_limited', 'Another transaction is being built from here. Wait a moment and try again.')
    try {
      return await buildQuote(req, reply)
    } finally {
      building.release(key)
    }
  })

  async function buildQuote(req: FastifyRequest, reply: FastifyReply) {
    const { method } = z.object({ method: z.enum(TX_METHODS) }).parse(req.params)
    if (config.pause?.methods.has(method)) return fail(reply, 503, 'paused', PAUSED)
    const sender = base.parse(req.body).sender
    const ipHash = hashIp(req.clientIp, config.ipSalt)
    const slippageBps = BigInt(z.object({ slippageBps: slippage }).passthrough().parse(req.body ?? {}).slippageBps)
    const explicitMin = z.object({ minOut: z.coerce.bigint().min(1n).optional() }).passthrough().parse(req.body ?? {}).minOut
    // a Falcon (Pera Quantum) account signs with a Falcon-1024 signature (pqsig): its transactions
    // cost more to verify, so each one it signs carries 2 more min fees
    const falcon = z.object({ falcon: z.boolean().default(false) }).passthrough().parse(req.body ?? {}).falcon

    // building costs node calls: cap the live quotes per IP, and per sender within that IP, before any of them
    const { fromIp, fromSender } = countOpenQuotes(quotes, sender, ipHash, Date.now())
    if (fromIp >= MAX_QUOTES_PER_IP || fromSender >= MAX_QUOTES_PER_SENDER) return fail(reply, 429, 'rate_limited', 'Too many open quotes. Finish or wait for the last ones (about a minute).')
    if (quotes.size >= MAX_QUOTES) return fail(reply, 503, 'busy')

    // fresh params for this group: its validity window starts at the current round
    const params = await algod.getTransactionParams().do()
    algorand.setSuggestedParamsCache(params, new Date(Date.now() + 1_000))
    const minFee = BigInt(params.minFee)

    let p: Plan
    try {
      p = await plan(method, req.body)
    } catch (e) {
      if (e instanceof Refused) return fail(reply, 422, 'refused', e.message)
      throw e
    }
    // the sponsor's carrier is in the group only while it can pay the simulation's fee: a drained
    // sponsor turns sponsoring off, it never stops the groups users pay for themselves
    const usable = sponsor !== undefined && !config.pause?.sponsor && (await sponsor.spendable()) >= MIN_SPENDABLE_MICRO
    // pass 1: as asked, to read the output, the inner transactions and any refusal
    const simCarrier = usable ? { sender: sponsor.address, fee: SIM_FEE } : null
    let first: algosdk.modelsv2.PendingTransactionResponse[]
    let firstBuilt: Composed
    try {
      firstBuilt = await p.compose({ minOut: 0n, mainFee: simCarrier ? 0n : SIM_FEE, carrier: simCarrier })
      first = await simulate(firstBuilt.txns)
    } catch (e) {
      if (e instanceof Refused) return fail(reply, 422, 'refused', e.message)
      throw e
    }
    // a split trade (routing v2): each leg's output from its own swap, the result is their sum
    const legOuts = firstBuilt.legs?.map((l) => l.read(first[l.idx]!))
    const out = legOuts !== undefined ? (legOuts.some((o) => o === null) ? null : legOuts.reduce<bigint>((s, o) => s + o!, 0n)) : p.output(first[firstBuilt.mainIdx]!)
    const inner = first.reduce((s, r) => s + innerCount(r), 0)
    const userCount = firstBuilt.txns.length - (simCarrier ? 1 : 0)
    // one min fee per transaction, inner ones included, plus one for the opcode budget moving a little
    const feeFor = (outer: number) => minFee * BigInt(outer + inner + 1 + (falcon ? 2 * userCount : 0))

    // a pool sell pays its Terminal fee out of the ALGO the swap brings: a minOut far under the output is refused
    if (p.poolSell === true && minOutTooLow(explicitMin, out)) return fail(reply, 422, 'min_out_too_low', 'The minimum you would get back is more than 50% under the expected amount. Raise it, or leave it out.')
    const minOut = p.slippage ? (explicitMin ?? (out !== null ? (out * (10_000n - slippageBps)) / 10_000n : 0n)) : 0n
    if (p.slippage && minOut === 0n) return fail(reply, 422, 'amount_too_small', 'This amount buys nothing after fees.')
    const legMins = legOuts !== undefined ? legMinimums(legOuts, out, slippageBps, explicitMin) : undefined
    if (p.slippage && legMins?.some((m) => m === 0n)) return fail(reply, 422, 'amount_too_small', 'This amount buys nothing after fees.')

    let sponsored = false
    let reason: string | undefined = !sponsor ? 'sponsor_not_configured' : config.pause?.sponsor ? 'sponsor_paused' : usable ? undefined : 'sponsor_low_balance'
    let feeMicro = feeFor(userCount)
    // a pool sell is judged on the ALGO it is sure to bring (its minimum out), not on the simulated output
    const tradeMicro = p.trade(p.poolSell === true ? minOut : out)
    if (usable) {
      const withCarrier = feeFor(userCount + 1)
      const d = await sponsor.decide({ address: sender, ipHash, method, tradeMicro, feeMicro: withCarrier, ...(p.claim !== undefined ? { claimMicro: p.claim } : {}) })
      if (d.sponsored) {
        sponsored = true
        feeMicro = withCarrier
      } else reason = d.reason
    }

    // pass 2: the real group, references filled in by simulation, then the group id
    const built = await p.compose({ minOut, out, mainFee: sponsored ? 0n : feeMicro, carrier: sponsored ? { sender: sponsor!.address, fee: feeMicro } : null, ...(legMins !== undefined ? { legMins } : {}) })
    // both passes hold the same transactions: a split decided on the first stays a split on the second
    if ((built.legs === undefined) !== (legMins === undefined)) throw new Error('the route changed between the two passes')
    const atc = new algosdk.AtomicTransactionComposer()
    const empty = algosdk.makeEmptyTransactionSigner()
    for (const t of built.txns) {
      Reflect.deleteProperty(t, 'group')
      atc.addTransaction({ txn: t, signer: empty })
    }
    let txns: algosdk.Transaction[]
    try {
      // filling the references is a simulation too
      txns = (await limited(() => withDeadline(populateAppCallResources(atc, algod), SIMULATE_TIMEOUT_MS))).buildGroup().map((t) => t.txn)
    } catch (e) {
      if ((e as { publicError?: string }).publicError === 'busy') throw e
      const msg = (e as Error).message
      return fail(reply, 422, 'refused', why(msg, method))
    }
    // a split's Tinyman call must still name only its own pool once references are filled in, or the
    // browser's guard refuses it: answer here instead of handing out a group nobody can sign
    if (built.legs !== undefined && built.route !== undefined) {
      const tIdx = built.legs[0]!.idx
      const tCall = txns[tIdx]
      const tPool = txns[tIdx - 1]?.payment?.receiver.toString() ?? txns[tIdx - 1]?.assetTransfer?.receiver.toString() ?? ''
      if (tCall === undefined || !tinymanLegClean(tCall, tPool, tradedAsset(txns) ?? 0n)) {
        app.log.warn({ method }, 'split trade: the Tinyman call got references the guard refuses')
        return fail(reply, 422, 'refused', 'This trade could not be split safely between the pools right now. Try a smaller amount.')
      }
    }
    // the API composed this group; still, nothing is kept (or paid for) that calls an app it does not serve
    for (const t of txns) {
      if (t.applicationCall !== undefined && !served(t.applicationCall.appIndex)) throw new Error(`built a group calling app ${t.applicationCall.appIndex}`)
      if (appCallRefs(t) > MAX_APP_REFS) throw new Error(`built an app call with ${appCallRefs(t)} references`)
    }
    const carrierIdx = sponsored ? txns.length - 1 : null
    const userIdx = txns.map((_, i) => i).filter((i) => i !== carrierIdx)

    const q: Quote = {
      id: randomUUID(),
      method,
      address: sender,
      ipHash,
      unsigned: txns.map((t) => algosdk.encodeUnsignedTransaction(t)),
      txns,
      userIdx,
      carrierIdx,
      mainIdx: built.mainIdx,
      ...(built.legs !== undefined ? { legIdx: built.legs.map((l) => l.idx) } : {}),
      launch: p.launch,
      feeMicro,
      nonTrade: tradeMicro === null,
      falcon,
      refPending: built.refPending ?? null,
      links: p.links ?? null,
      // the wallet must sign while the group can still land: never past its last valid round
      expiresAt: Date.now() + Math.min(QUOTE_TTL_MS, Math.max(0, Number(txns.reduce((m, t) => (t.lastValid < m ? t.lastValid : m), txns[0]!.lastValid) - BigInt(params.firstValid))) * MIN_ROUND_MS),
    }
    if (quotes.size >= MAX_QUOTES) return fail(reply, 503, 'busy')
    quotes.set(q.id, q)

    reply.header('cache-control', 'no-store')
    return {
      quoteId: q.id,
      expiresAt: q.expiresAt,
      lastValidRound: txns[0]!.lastValid,
      txns: q.unsigned.map((b) => Buffer.from(b).toString('base64')),
      signIndexes: userIdx,
      sponsored,
      ...(reason ? { reason } : {}),
      feeMicro,
      userFeeMicro: sponsored ? 0n : feeMicro,
      expectedOut: out,
      minOut: p.slippage ? minOut : null,
      // the Terminal fee in this group (microAlgo), shown before signing; null: none
      terminalFeeMicro: built.terminalFee ?? null,
      // a split trade (routing v2): what goes into each pool, shown before signing
      ...(built.route !== undefined ? { route: built.route } : {}),
      // the first limit order on a token pays the orders contract's opt-in to it (0.1 ALGO), shown before signing
      ...(p.contractOptIn !== undefined ? { contractOptInMicro: p.contractOptIn } : {}),
      // a $QWOOP holder's lower fee (the site shows "discounted fees")
      ...(built.feeDiscount === true ? { feeDiscount: true } : {}),
      // the part of it paid to the author of the call this trader liked, shown before signing
      ...(built.callAuthor !== undefined ? { callAuthor: built.callAuthor, callAuthorMicro: built.callAuthorFee ?? 0n } : {}),
    }
  }
}

/** The most Pact pools of one token the Terminal reads on chain before a trade (each is one node call). */
export const MAX_PACT_POOLS = 16

/**
 * The app ids of every Pact pool of this token the Terminal has seen (market_pools), in a fixed
 * order that nothing about a pool (its size, its price) can change; null when there are more than
 * MAX_PACT_POOLS, so the caller leaves Pact out instead of picking some of them.
 */
export async function pactPoolIds(db: QwoopDb, asset: bigint): Promise<bigint[] | null> {
  const r = await sql<{ app_id: bigint | string }>`
    select distinct app_id from qwoop.market_pools where asset_id = ${asset} and amm = 'pact'
    order by app_id limit ${MAX_PACT_POOLS + 1}`.execute(db)
  if (r.rows.length > MAX_PACT_POOLS) return null
  return r.rows.map((x) => BigInt(x.app_id))
}

/** The least ALGO a Terminal pool must hold to be traded on (the browser's guard has the same floor). */
export const MIN_POOL_ALGO_MICRO = 50_000_000n
/** The most one Terminal trade may move its pool's price, in basis points (the guard has the same cap): a backstop against a near-empty pool; the venue choice (best output from on-chain reserves) is the main defence. */
export const MAX_PRICE_IMPACT_BPS = 5_000n

/** A Tinyman v2 pool's reserves, as tinymanNow read them: ALGO and the token. */
type Reserves = { algo: bigint; token: bigint }
/** The token's canonical Tinyman v2 pool now: its address, reserves and fee (total_fee_share, bps). */
export type TinymanNow = Reserves & { pool: string; feeBps: bigint }
/**
 * Where a Terminal trade goes: the best single pool (`pool`, with `pact` for a Pact pool or the
 * Tinyman pool's `reserves`), and, when the token has both a deep Tinyman v2 pool and deep Pact pools,
 * those pools for a split (`splitWith`, decided in poolSwap on the exact amount).
 */
type Venue = { pool: string; pact?: PactPool; reserves?: Reserves; splitWith?: { tinyman: TinymanNow; pactPools: PactPool[] } }

/** Tinyman v2's output for a fixed input: the pool's fee share of the input (rounded up) stays in the pool. */
const tinymanOut = (t: Reserves & { feeBps: bigint }, buy: boolean, amountIn: bigint): bigint => tinymanSwapOut({ reserveAlgo: t.algo, reserveAsset: t.token }, buy, amountIn, t.feeBps)

/** One pool a Terminal trade could go through, with what it would pay for this trade. */
export interface VenueCandidate {
  pool: string
  pact?: PactPool
  algo: bigint
  token: bigint
  out: bigint
}

/**
 * The venue of a Terminal trade, from pools read on chain now: of the token's canonical Tinyman v2
 * pool (`tinyman`, at its own fee) and its Pact pools (`pactVault` null: Pact is off), the one that
 * pays the most. A pool under MIN_POOL_ALGO_MICRO is never chosen, and a trade that alone would move
 * the chosen pool's price more than MAX_PRICE_IMPACT_BPS is refused.
 */
export function bestVenue(tinyman: TinymanNow | null, pactPools: readonly PactPool[], pactVault: string | null, buy: boolean, amountIn: bigint): VenueCandidate {
  const all: VenueCandidate[] = []
  if (tinyman !== null) all.push({ pool: tinyman.pool, algo: tinyman.algo, token: tinyman.token, out: tinymanOut(tinyman, buy, amountIn) })
  if (pactVault !== null) for (const p of pactPools) all.push({ pool: pactVault, pact: p, algo: p.reserveAlgo, token: p.reserveAsset, out: pactSwapOut(p, buy, amountIn) })
  if (all.length === 0) throw new Refused(pactVault === null ? 'This token has no Tinyman v2 pool with ALGO.' : 'This token has no pool with ALGO on Tinyman v2 or Pact.')
  const deep = all.filter((c) => c.algo >= MIN_POOL_ALGO_MICRO)
  if (deep.length === 0) throw new Refused(`This token's pools hold under ${MIN_POOL_ALGO_MICRO / 1_000_000n} ALGO: too thin to trade safely here.`)
  const best = deep.reduce((a, c) => (c.out > a.out ? c : a))
  if (best.out === 0n || priceImpactBps(best, buy, amountIn) > MAX_PRICE_IMPACT_BPS)
    throw new Refused(`This trade alone would move the price more than ${Number(MAX_PRICE_IMPACT_BPS) / 100}%: try a smaller amount.`)
  return best
}

/**
 * What a split's two more transactions (a second deposit and a second swap call) and their inner
 * transactions cost in network fees, microAlgo; a Falcon account pays SPLIT_FALCON_EXTRA_MICRO more
 * (2 more min fees on each of the 2 transactions it signs). A split must gain more than this.
 */
export const SPLIT_EXTRA_FEE_MICRO = 4_000n
export const SPLIT_FALCON_EXTRA_MICRO = 4_000n

/** One Terminal trade in two legs: `tinymanIn` to the token's Tinyman v2 pool, `pactIn` to its Pact pool. */
export interface SplitVenue {
  tinyman: TinymanNow
  pact: PactPool
  tinymanIn: bigint
  pactIn: bigint
  tinymanOut: bigint
  pactOut: bigint
  /** tinymanOut + pactOut. */
  out: bigint
}

/**
 * Routing v2 (a): the split of `toPool` (a buy's ALGO after the Terminal fee, or a sell's tokens)
 * between the token's Tinyman v2 pool and one Pact pool, or null to stay on one pool. A split is
 * chosen only when it pays more than the better pool alone by 0.05% of the output and by more than
 * its extra network fee (`extraFeeMicro`, priced in tokens at Tinyman's price on a buy), with each
 * leg at least 5% of the input (packages/market bestSplit), both pools at least MIN_POOL_ALGO_MICRO
 * deep and neither leg moving its pool's price past MAX_PRICE_IMPACT_BPS. Of several Pact pools the
 * one that pays the most for the whole trade is the second leg.
 */
export function splitVenue(tinyman: TinymanNow | null, pactPools: readonly PactPool[], buy: boolean, toPool: bigint, extraFeeMicro: bigint): SplitVenue | null {
  if (tinyman === null || tinyman.algo < MIN_POOL_ALGO_MICRO || toPool <= 0n) return null
  let pact: PactPool | null = null
  let pactBest = -1n
  for (const p of pactPools) {
    if (p.reserveAlgo < MIN_POOL_ALGO_MICRO) continue
    const o = pactSwapOut(p, buy, toPool)
    if (o > pactBest) {
      pact = p
      pactBest = o
    }
  }
  if (pact === null) return null
  const minGainOut = buy ? (tinyman.algo > 0n ? (extraFeeMicro * tinyman.token) / tinyman.algo : 0n) : extraFeeMicro
  const r = bestSplit(tinymanLeg({ reserveAlgo: tinyman.algo, reserveAsset: tinyman.token, feeBps: tinyman.feeBps }, buy), pactLeg(pact, buy), toPool, { minGainOut })
  if (r === null || r.aOut === 0n || r.bOut === 0n) return null
  // the cap applies to each leg on its own pool
  if (priceImpactBps({ algo: tinyman.algo, token: tinyman.token, out: r.aOut }, buy, r.aIn) > MAX_PRICE_IMPACT_BPS) return null
  if (priceImpactBps({ algo: pact.reserveAlgo, token: pact.reserveAsset, out: r.bOut }, buy, r.bIn) > MAX_PRICE_IMPACT_BPS) return null
  return { tinyman, pact, tinymanIn: r.aIn, pactIn: r.bIn, tinymanOut: r.aOut, pactOut: r.bOut, out: r.out }
}

/** What a Terminal trade would give now, as the trade it builds would route it (terminalQuote). */
export interface TerminalQuote {
  side: 'buy' | 'sell'
  amountIn: bigint
  /** The Terminal fee, microAlgo: off the ALGO given on a buy, off the ALGO paid out on a sell. */
  terminalFee: bigint
  /** A buy: tokens out, base units. A sell: ALGO out after the fee, microAlgo. */
  out: bigint
  venue: 'tinyman' | 'pact' | 'split'
  /** On a split, what goes into each pool (ALGO after the fee on a buy, tokens on a sell). */
  split: { tinymanIn: bigint; pactIn: bigint } | null
  /** How far below the pool's price before the trade it fills (the larger leg's, on a split), bps. */
  priceImpactBps: bigint
}

/**
 * A Terminal trade's estimate, from pools read now, by the same rules as the trade itself: the venue
 * of bestVenue (the deepest-paying pool, floors and price-impact cap included), the Terminal fee of
 * poolSwap (`feeBps`: the base fee, a wallet with a discount pays less), and the split of splitVenue
 * when it pays more. `tinymanHeld`: buys into the Tinyman pool are paused, so a buy neither goes
 * there nor splits. Throws Refused as the trade would.
 */
export function terminalQuote(tinyman: TinymanNow | null, pactPools: readonly PactPool[], pactVault: string | null, buy: boolean, amountIn: bigint, feeBps: bigint, tinymanHeld = false): TerminalQuote {
  const tm = buy && tinymanHeld ? null : tinyman
  if (buy && tinymanHeld && (pactVault === null || pactPools.length === 0)) throw new Refused('Buys into this token\'s Tinyman pool are paused by the reserve watch. Selling still works.')
  const best = bestVenue(tm, pactPools, pactVault, buy, amountIn)
  const buyFee = buy ? (amountIn * feeBps) / 10_000n : 0n
  const toPool = amountIn - buyFee
  if (toPool <= 0n) throw new Refused('This amount buys nothing after fees.')
  const deepPact = pactVault !== null ? pactPools.filter((p) => p.reserveAlgo >= MIN_POOL_ALGO_MICRO) : []
  const two = tm !== null && deepPact.length > 0 ? splitVenue(tm, deepPact, buy, toPool, SPLIT_EXTRA_FEE_MICRO) : null
  let gross: bigint
  let impact: bigint
  if (two !== null) {
    gross = two.out
    const a = priceImpactBps({ algo: two.tinyman.algo, token: two.tinyman.token, out: two.tinymanOut }, buy, two.tinymanIn)
    const b = priceImpactBps({ algo: two.pact.reserveAlgo, token: two.pact.reserveAsset, out: two.pactOut }, buy, two.pactIn)
    impact = a > b ? a : b
  } else {
    gross = best.pact ? pactSwapOut(best.pact, buy, toPool) : tinymanOut(tm!, buy, toPool)
    impact = priceImpactBps({ algo: best.algo, token: best.token, out: gross }, buy, toPool)
  }
  const sellFee = buy ? 0n : (gross * feeBps) / 10_000n
  return {
    side: buy ? 'buy' : 'sell',
    amountIn,
    terminalFee: buy ? buyFee : sellFee,
    out: buy ? gross : gross - sellFee,
    venue: two !== null ? 'split' : best.pact ? 'pact' : 'tinyman',
    split: two !== null ? { tinymanIn: two.tinymanIn, pactIn: two.pactIn } : null,
    priceImpactBps: impact,
  }
}

/** A sell's ALGO out on the constant product, fee left out: only to decide which referral levels to pay. */
const roughSellOut = (r: Reserves, tokensIn: bigint): bigint => (r.token + tokensIn > 0n ? (tokensIn * r.algo) / (r.token + tokensIn) : 0n)

/** How far below the spot price (before the trade, fees left out) a trade's output is, in basis points. */
export function priceImpactBps(r: { algo: bigint; token: bigint; out: bigint }, buy: boolean, amountIn: bigint): bigint {
  const [rin, rout] = buy ? [r.algo, r.token] : [r.token, r.algo]
  const ideal = amountIn * rout
  if (ideal === 0n) return 10_000n
  const got = r.out * rin
  return got >= ideal ? 0n : ((ideal - got) * 10_000n) / ideal
}
