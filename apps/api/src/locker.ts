import { type AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import type { AppClient } from '@algorandfoundation/algokit-utils/types/app-client'
import lockerSpec from '@qwoop/contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import algosdk from 'algosdk'
import { z } from 'zod'
import type { LaunchRef } from './launch.js'
import { address } from './routes/public.js'
import { type RetryOptions, sameProgram, withRetry } from './startup.js'

/**
 * QwoopLocker through the transaction builder (routes/tx.ts): the groups for a lock, a withdrawal
 * and an extension, built here, kept, checked and sent there like every other group, so the same
 * byte-for-byte check, quote caps and fee sponsor apply. Off (the methods answer 404) until
 * QWOOP_LOCKER_APP_ID is set.
 *
 * The locker (contracts/smart_contracts/qwoop_locker) is immutable and has no admin: nobody, the
 * owner and Qwoop included, can take tokens out before the unlock time, and only the owner can
 * after it. The groups:
 *   lock, first lock of an ASA:  [pay optInCost, optIn(asset), axfer amount, pay lockBoxMbr, lock(unlockAt)]
 *   lock, next locks of it:      [axfer amount, pay lockBoxMbr, lock(unlockAt)]
 *   withdrawLock:                [opt-in to the ASA, if the owner left it,] withdraw(id)
 *   extendLock:                  extend(id, unlockAt)
 * then the sponsor's fee carrier when it pays. The payments are exact minimum balances (the lock's
 * box, the locker's holding of a new ASA), never a fee: the box deposit comes back with the tokens.
 */

export const LOCKER_METHODS = ['lock', 'withdrawLock', 'extendLock'] as const
export type LockerMethod = (typeof LOCKER_METHODS)[number]
export const isLockerMethod = (m: string): m is LockerMethod => (LOCKER_METHODS as readonly string[]).includes(m)

/** The locker's own longest lock (MAX_LOCK_SECONDS in the contract): 10 years. */
export const MAX_LOCK_SECONDS = 315_532_800n
/**
 * The unlock time a request may ask for: at least a minute ahead (the contract compares it with the
 * last block's time, which trails the clock by a few seconds) and an hour short of the contract's
 * cap (the same reason, the other way).
 */
export const MIN_LOCK_AHEAD_SECONDS = 60n
export const CAP_MARGIN_SECONDS = 3_600n

export { lockerSpec }

/** Same shape as routes/tx.ts' Compose and Plan (kept structural, so this file needs nothing from there at run time). */
type Compose = (o: { minOut: bigint; out?: bigint | null; mainFee: bigint; carrier: { sender: string; fee: bigint } | null }) => Promise<{ txns: algosdk.Transaction[]; mainIdx: number }>
export interface LockerPlan {
  compose: Compose
  trade: (simOut: bigint | null) => bigint | null
  slippage: boolean
  output: (r: algosdk.modelsv2.PendingTransactionResponse) => bigint | null
  launch: LaunchRef | null
}

/** One lock as its box holds it (the contract's LockRecord: owner, asset, amount, unlockAt, createdAt; 64 bytes). */
export interface LockRecord {
  owner: string
  asset: bigint
  amount: bigint
  unlockAt: bigint
  createdAt: bigint
}

const u64 = (b: Uint8Array, at: number) => algosdk.bytesToBigInt(b.subarray(at, at + 8))

export function decodeLockRecord(v: Uint8Array): LockRecord {
  if (v.length !== 64) throw new Error(`lock box has ${v.length} bytes, expected 64`)
  return { owner: algosdk.encodeAddress(v.subarray(0, 32)), asset: u64(v, 32), amount: u64(v, 40), unlockAt: u64(v, 48), createdAt: u64(v, 56) }
}

/** The box of lock `id`: "l" + the id as 8 bytes, big-endian. */
export const lockBoxName = (id: bigint): Uint8Array => new Uint8Array([0x6c, ...algosdk.bigIntToBytes(id, 8)])
/** The per-asset total box, there once the locker holds the ASA: "t" + the asset id. */
export const totalBoxName = (asset: bigint): Uint8Array => new Uint8Array([0x74, ...algosdk.bigIntToBytes(asset, 8)])

const ABI_RETURN = Buffer.from('151f7c75', 'hex')
/** A uint64 ABI return value (the new lock's id), or null. */
function returnU64(r: algosdk.modelsv2.PendingTransactionResponse): bigint | null {
  const last = (r.logs ?? []).at(-1)
  if (last === undefined || last.length !== 12 || !Buffer.from(last.slice(0, 4)).equals(ABI_RETURN)) return null
  return algosdk.bytesToBigInt(last.slice(4))
}

/** UTC date and time, for the messages a refusal shows. */
export const utc = (s: bigint) => new Date(Number(s) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

/** Whether an app runs this build's locker code (the API refuses to start otherwise: startupChecks in main.ts). */
export const isLockerProgram = (onChain: Uint8Array): boolean => sameProgram(onChain, lockerSpec.byteCode.approval)

/**
 * Before serving: QWOOP_LOCKER_APP_ID must be this build's locker. A wrong id would have the API
 * build groups that pay another app, and show its lookalike events as locks. Throws with the reason.
 */
export async function lockerStartupCheck(algod: Pick<algosdk.Algodv2, 'getApplicationByID'>, appId: bigint, retry?: RetryOptions): Promise<void> {
  let approval: Uint8Array | undefined
  try {
    approval = (await withRetry(() => algod.getApplicationByID(appId).do(), retry)).params?.approvalProgram
  } catch (e) {
    throw new Error(`locker ${appId} (QWOOP_LOCKER_APP_ID) could not be read from the node: ${(e as Error).message}`)
  }
  if (approval === undefined || !isLockerProgram(approval)) throw new Error(`locker ${appId} (QWOOP_LOCKER_APP_ID) runs other code than this build's QwoopLocker artifact`)
}

export interface LockerDeps {
  algorand: AlgorandClient
  appId: bigint
  /** A refusal shown to the user (routes/tx.ts' Refused). */
  refuse: (message: string) => Error
  /** The fee and validity window of a transaction in the group (routes/tx.ts' fee()). */
  fee: (v: bigint) => { staticFee: ReturnType<typeof microAlgo>; validityWindow: bigint }
  /** Unix seconds now: by default the latest block's timestamp, the clock the contract checks (tests may pass their own). */
  now?: () => Promise<bigint>
}

/** How long the two exact payments (read from the contract) are kept: they change only with the network's minimum balances. */
const COSTS_TTL_MS = 3_600_000

/** Reads the locker's chain state (boxes, counter, its readonly costs) for the builder and the routes. */
export class LockerReader {
  readonly client: AppClient
  private costs: { at: number; v: Promise<{ lockBoxMbr: bigint; optInCost: bigint }> } | null = null

  constructor(
    private readonly algorand: AlgorandClient,
    readonly appId: bigint,
  ) {
    this.client = algorand.client.getAppClientById({ appSpec: JSON.stringify(lockerSpec), appId })
  }

  get address(): string {
    return this.client.appAddress.toString()
  }

  /** The costs as last read from the contract, or null before the first read. */
  async knownCosts(): Promise<{ lockBoxMbr: bigint; optInCost: bigint } | null> {
    return this.costs === null ? null : this.costs.v.catch(() => null)
  }

  /**
   * lockBoxMbr and optInCost, the exact payments a lock takes, from the contract's own readonly
   * methods: a simulation, nothing is sent, but its fee must be payable, so `sender` is the wallet
   * that asks for the lock (it pays those payments and more).
   */
  exactCosts(sender: string): Promise<{ lockBoxMbr: bigint; optInCost: bigint }> {
    if (this.costs !== null && Date.now() - this.costs.at < COSTS_TTL_MS) return this.costs.v
    const v = (async () => {
      const r = await this.algorand
        .newGroup()
        .addAppCallMethodCall(await this.client.params.call({ method: 'lockBoxMbr', args: [], sender, staticFee: microAlgo(1_000) }))
        .addAppCallMethodCall(await this.client.params.call({ method: 'optInCost', args: [], sender, staticFee: microAlgo(1_000) }))
        .simulate({ skipSignatures: true, allowUnnamedResources: true })
      const [box, optIn] = (r.returns ?? []).map((x) => x.returnValue)
      if (typeof box !== 'bigint' || typeof optIn !== 'bigint') throw new Error('the locker returned no costs')
      return { lockBoxMbr: box, optInCost: optIn }
    })()
    this.costs = { at: Date.now(), v }
    // a failed read is not kept
    v.catch(() => {
      if (this.costs?.v === v) this.costs = null
    })
    return v
  }

  /** Whether the locker holds the ASA already (its total box exists): no optIn in the group then. */
  async isOptedIn(asset: bigint): Promise<boolean> {
    try {
      await this.algorand.client.algod.getApplicationBoxByName(this.appId, totalBoxName(asset)).do()
      return true
    } catch (e) {
      if (isNotFound(e)) return false
      throw e
    }
  }

  /** A lock from its box, or null when there is none (never made, or withdrawn: the box is deleted). */
  async lock(id: bigint): Promise<LockRecord | null> {
    try {
      const b = await this.algorand.client.algod.getApplicationBoxByName(this.appId, lockBoxName(id)).do()
      return decodeLockRecord(b.value)
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  /**
   * The latest block's timestamp (unix seconds): what the contract compares unlock times with
   * (Global.latestTimestamp). It trails the wall clock by a few seconds; the wall clock stands in when
   * the node does not answer. Two algod reads, only when a locker group is built.
   */
  async chainNow(): Promise<bigint> {
    try {
      const algod = this.algorand.client.algod
      const s = await algod.status().do()
      return BigInt((await algod.block(s.lastRound).headerOnly(true).do()).block.header.timestamp)
    } catch {
      return BigInt(Math.floor(Date.now() / 1000))
    }
  }

  /** The locker's counter (global "n"): the id the next lock gets. */
  async lockCount(): Promise<bigint> {
    const a = await this.algorand.client.algod.getApplicationByID(this.appId).do()
    for (const kv of a.params?.globalState ?? []) if (Buffer.from(kv.key).toString() === 'n') return BigInt(kv.value.uint)
    return 0n
  }
}

function isNotFound(e: unknown): boolean {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null
  return Number(o?.response?.status ?? o?.status) === 404
}

/** Box MBR: 2,500 + 400 x (key + value) microAlgo (the protocol's current numbers). */
const boxMbr = (bytes: bigint) => 2_500n + 400n * bytes
/**
 * What the two exact payments are on today's protocol: the lock box ("l" + 8-byte id, a 64-byte
 * LockRecord) and the opt-in (0.1 ALGO holding + the total box, "t" + 8-byte asset id, a uint64).
 * Shown before a quote; the builder always uses what the contract itself returns.
 */
export const PROTOCOL_COSTS = { lockBoxMbr: boxMbr(1n + 8n + 64n), optInCost: 100_000n + boxMbr(1n + 8n + 8n) } as const

/** Lock boxes a lock group names: the id the quote saw and the next ones, so locks sent by others meanwhile do not break it. */
const LOCK_BOX_REFS = 4

const uint = (max: bigint) => z.coerce.bigint().min(0n).max(max)
const assetField = z.coerce.bigint().min(1n).max(2n ** 63n - 1n)
const lockIdField = uint(2n ** 63n - 1n)
const unixField = z.coerce.bigint().min(1n).max(2n ** 40n)

/**
 * The plans of the three locker methods. Checks the request against the chain before anything is
 * simulated, so the common mistakes get a plain answer; the contract checks it all again.
 */
export function lockerPlanner(d: LockerDeps): { reader: LockerReader; plan: (method: LockerMethod, body: unknown) => Promise<LockerPlan> } {
  const { algorand, refuse, fee } = d
  const reader = new LockerReader(algorand, d.appId)
  const app = reader.address
  const now = d.now ?? (() => reader.chainNow())
  const carry = (g: ReturnType<AlgorandClient['newGroup']>, carrier: { sender: string; fee: bigint } | null) => {
    if (carrier) g.addPayment({ sender: carrier.sender, receiver: carrier.sender, amount: microAlgo(0), ...fee(carrier.fee) })
  }
  const optedIn = async (who: string, asset: bigint): Promise<boolean> => {
    try {
      await algorand.client.algod.accountAssetInformation(who, asset).do()
      return true
    } catch {
      return false
    }
  }
  const unlockWindow = async (unlockAt: bigint) => {
    const t = await now()
    if (unlockAt < t + MIN_LOCK_AHEAD_SECONDS) throw refuse('The unlock date must be in the future.')
    if (unlockAt > t + MAX_LOCK_SECONDS - CAP_MARGIN_SECONDS) throw refuse('The unlock date can be at most 10 years from now.')
  }
  const ownLock = async (id: bigint, sender: string): Promise<LockRecord> => {
    const rec = await reader.lock(id)
    if (rec === null) throw refuse('This lock does not exist, or it was already withdrawn.')
    if (rec.owner !== sender) throw refuse('Only the wallet that made this lock can do that.')
    return rec
  }

  async function plan(method: LockerMethod, body: unknown): Promise<LockerPlan> {
    switch (method) {
      case 'lock': {
        const b = z.object({ sender: address, assetId: assetField, amount: z.coerce.bigint().min(1n).max(2n ** 64n - 1n), unlockAt: unixField }).parse(body)
        await unlockWindow(b.unlockAt)
        const [ready, costs, n] = await Promise.all([reader.isOptedIn(b.assetId), reader.exactCosts(b.sender), reader.lockCount()])
        if (!(await optedIn(b.sender, b.assetId))) throw refuse('This wallet does not hold this token.')
        const boxReferences = [...Array.from({ length: LOCK_BOX_REFS }, (_, k) => ({ appId: d.appId, name: lockBoxName(n + BigInt(k)) })), { appId: d.appId, name: totalBoxName(b.assetId) }]
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = algorand.newGroup()
          if (!ready) {
            const pay = await algorand.createTransaction.payment({ sender: b.sender, receiver: app, amount: microAlgo(costs.optInCost), ...fee(0n) })
            g.addAppCallMethodCall(await reader.client.params.call({ method: 'optIn', args: [pay, b.assetId], sender: b.sender, assetReferences: [b.assetId], boxReferences: [{ appId: d.appId, name: totalBoxName(b.assetId) }], ...fee(0n) }))
          }
          const axfer = await algorand.createTransaction.assetTransfer({ sender: b.sender, receiver: app, assetId: b.assetId, amount: b.amount, ...fee(0n) })
          const pay = await algorand.createTransaction.payment({ sender: b.sender, receiver: app, amount: microAlgo(costs.lockBoxMbr), ...fee(0n) })
          g.addAppCallMethodCall(await reader.client.params.call({ method: 'lock', args: [axfer, pay, b.unlockAt], sender: b.sender, boxReferences, ...fee(mainFee) }))
          carry(g, carrier)
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: ready ? 2 : 4 }
        }
        return { compose, trade: () => null, slippage: false, output: returnU64, launch: null }
      }
      case 'withdrawLock': {
        const b = z.object({ sender: address, lockId: lockIdField }).parse(body)
        const rec = await ownLock(b.lockId, b.sender)
        if (rec.unlockAt > (await now())) throw refuse(`Still locked until ${utc(rec.unlockAt)}. Nobody can withdraw it before then.`)
        // the tokens go back to the owner's wallet, which must hold the ASA (an owner who left it opts in again here)
        const optIn = !(await optedIn(b.sender, rec.asset))
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = algorand.newGroup()
          if (optIn) g.addAssetOptIn({ sender: b.sender, assetId: rec.asset, ...fee(0n) })
          g.addAppCallMethodCall(await reader.client.params.call({ method: 'withdraw', args: [b.lockId], sender: b.sender, assetReferences: [rec.asset], boxReferences: [{ appId: d.appId, name: lockBoxName(b.lockId) }, { appId: d.appId, name: totalBoxName(rec.asset) }], ...fee(mainFee) }))
          carry(g, carrier)
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: optIn ? 1 : 0 }
        }
        return { compose, trade: () => null, slippage: false, output: () => null, launch: null }
      }
      case 'extendLock': {
        const b = z.object({ sender: address, lockId: lockIdField, unlockAt: unixField }).parse(body)
        const rec = await ownLock(b.lockId, b.sender)
        if (b.unlockAt <= rec.unlockAt) throw refuse(`The new date must be later than the current one, ${utc(rec.unlockAt)}. A lock can only be extended, never shortened.`)
        await unlockWindow(b.unlockAt)
        const compose: Compose = async ({ mainFee, carrier }) => {
          const g = algorand.newGroup()
          g.addAppCallMethodCall(await reader.client.params.call({ method: 'extend', args: [b.lockId, b.unlockAt], sender: b.sender, boxReferences: [{ appId: d.appId, name: lockBoxName(b.lockId) }], ...fee(mainFee) }))
          carry(g, carrier)
          const { transactions } = await g.buildTransactions()
          return { txns: transactions, mainIdx: 0 }
        }
        return { compose, trade: () => null, slippage: false, output: () => null, launch: null }
      }
    }
  }

  return { reader, plan }
}
