import algosdk from 'algosdk'
import { decodeExact } from './exactTxn'
import { GroupRefused, checkFeeCap, checkNoNotes, checkValidity, checkWhole } from './guard'
import { LOCKER_APP } from './locker'

/**
 * The guard for QwoopLocker groups (lock, withdraw, extend), the same line of defence as lib/guard.ts:
 * before the wallet sees a group the API built, the browser checks it against the locker id baked into
 * the build and against what the user asked for. Every transaction the user signs must:
 *   - be sent by the connected account, never rekey it, never close it out or close out an asset;
 *   - be a payment, an asset transfer or an app call, and call only the locker, with NoOp;
 *   - pay ALGO only to the locker's address (the lock's storage deposit, and on a token's first lock the
 *     locker's holding of it), each within a small cap;
 *   - send tokens only to the locker (the lock itself: the token and amount typed), or opt the account
 *     itself in to the token it withdraws (0 tokens, to itself); never a clawback;
 * and the group must do exactly what was asked: one lock call with the unlock date shown, or one
 * withdraw or extend call for the lock the button belongs to. The group id, network, fee carrier and
 * total fee are checked as for any group (checkWhole), and so is the short validity window
 * (checkValidity, against the round lib/txGuard.ts reads). No transaction may carry a note (the API
 * writes none), and the fees the user pays are capped for what a locker call costs (feeCapFor with
 * LOCKER_INNER), not only by the general MAX_USER_FEE. An extension is checked against the lock's box
 * read from a public node (`lockOnChain`, read by lib/txGuard.ts): the lock id must name a lock of
 * this account, of the token and amount on screen, so an API cannot swap in another lock to extend.
 *
 * A lock's amount is typed in whole tokens and becomes base units with the token's decimals. The form
 * reads them from the chain, and the guard refuses a lock whose decimals differ from the ones a public
 * node gives (`assetDecimals`, read by lib/txGuard.ts, never the API): with a false count, a user would
 * lock 10^k times what they typed, for up to 10 years.
 */

export type LockerIntent =
  /** `decimals`: the token's decimals the form turned the typed amount into base units with. */
  | { kind: 'lock'; asset: bigint; amount: bigint; unlockAt: bigint; decimals: number }
  | { kind: 'withdrawLock'; lockId: bigint; asset: bigint }
  /** `asset`, `amount`: the lock the button belongs to, as the screen shows it. */
  | { kind: 'extendLock'; lockId: bigint; unlockAt: bigint; asset: bigint; amount: bigint }

/** The most a lock's storage deposit may be (the contract asks 0.0317 ALGO today, refunded at withdrawal). */
export const MAX_LOCK_BOX_PAY = 100_000n
/** The most a token's first lock pays for the locker's holding of it (0.1093 ALGO today). */
export const MAX_OPT_IN_PAY = 300_000n

/**
 * The most inner transactions one locker group needs: optIn sends 1 (the locker's opt-in), withdraw 2
 * (the tokens and the box refund), lock and extend none; one more to spare.
 */
export const LOCKER_INNER = 3n

const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
export const LOCKER_SELECTOR = {
  optIn: sel('optIn(pay,uint64)void'),
  lock: sel('lock(axfer,pay,uint64)uint64'),
  withdraw: sel('withdraw(uint64)void'),
  extend: sel('extend(uint64,uint64)void'),
}
const eq = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((v, i) => v === b[i])
const argU64 = (a: Uint8Array | undefined): bigint | null => (a !== undefined && a.length === 8 ? algosdk.bytesToBigInt(a) : null)
const refuse = (what: string) => new GroupRefused(`${what} Nothing was sent.`)

export interface LockerGuardOpts {
  /** The locker's app id; the build's NEXT_PUBLIC_QWOOP_LOCKER_APP_ID by default. */
  locker?: bigint | null
  /** base64 genesis hash every transaction must carry; undefined on LocalNet. */
  genesisHash?: string
  /** The current round read from a public node (lib/chain.ts readRound); undefined on LocalNet (only the window's width and the lease are checked). */
  round?: bigint
  /** The token's decimals read from the chain, for a lock; null only on LocalNet (no public node). Left out, a lock is refused. */
  assetDecimals?: number | null
  /**
   * For an extension: the lock's box read from the chain ('missing' when there is none); null only on
   * LocalNet (no public node). Left out, an extension is refused.
   */
  lockOnChain?: { owner: string; asset: bigint; amount: bigint } | 'missing' | null
}

/** The user's request (the button's own body, never the API's answer) as a locker intent. */
export function lockerIntent(method: string, body: Record<string, unknown>): LockerIntent {
  const big = (v: unknown, what: string): bigint => {
    if (typeof v === 'bigint' && v >= 0n) return v
    if ((typeof v === 'string' && /^\d{1,20}$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return BigInt(v)
    throw refuse(`The site could not read the ${what} of this lock.`)
  }
  switch (method) {
    case 'lock': {
      const decimals = body.decimals
      if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 19) throw refuse("The site could not read the token's decimals for this lock.")
      return { kind: 'lock', asset: big(body.assetId, 'token'), amount: big(body.amount, 'amount'), unlockAt: big(body.unlockAt, 'unlock date'), decimals }
    }
    case 'withdrawLock':
      return { kind: 'withdrawLock', lockId: big(body.lockId, 'lock number'), asset: big(body.assetId, 'token') }
    case 'extendLock':
      return { kind: 'extendLock', lockId: big(body.lockId, 'lock number'), unlockAt: big(body.unlockAt, 'unlock date'), asset: big(body.assetId, 'token'), amount: big(body.amount, 'amount') }
    default:
      throw refuse(`The site does not know what "${method}" should do.`)
  }
}

/** Throws GroupRefused with a plain reason when a locker group breaks a rule above. */
export function checkLockerGroup(blobs: Uint8Array[], signIndexes: number[], me: string, intent: LockerIntent, opts: LockerGuardOpts = {}): void {
  const locker = opts.locker === undefined ? LOCKER_APP : opts.locker
  if (locker === null) throw refuse('This site was built without the locker id, so it cannot check what you sign.')
  const txns = blobs.map((b) => {
    const t = decodeExact(b)
    if (t === null) throw refuse('A transaction in this group is not written the standard way, so your wallet could read it differently than this check did.')
    return t
  })
  checkWhole(txns, signIndexes, me, opts.genesisHash)
  checkValidity(txns, opts.round)
  // apps/api/src/locker.ts writes no note, and the calls send at most LOCKER_INNER inner transactions
  checkNoNotes(txns)
  checkFeeCap(txns, signIndexes, LOCKER_INNER)
  const lockerAddr = algosdk.getApplicationAddress(locker).toString()

  const mine = signIndexes.map((i) => {
    const t = txns[i]
    if (t === undefined) throw new GroupRefused('The wallet was asked to sign a transaction that is not in the group.')
    return { i, t }
  })
  for (const { t } of mine) {
    if (t.sender.toString() !== me) throw refuse('A transaction in this group is not from your account.')
    if (t.rekeyTo !== undefined) throw refuse('A transaction in this group would hand control of your account to another key.')
    switch (t.type) {
      case algosdk.TransactionType.pay: {
        const p = t.payment!
        if (p.closeRemainderTo !== undefined) throw refuse('A payment in this group would empty your account.')
        if (p.receiver.toString() !== lockerAddr) throw refuse('A payment in this group goes to an address that is not the Qwoop locker.')
        break
      }
      case algosdk.TransactionType.axfer: {
        const a = t.assetTransfer!
        if (a.closeRemainderTo !== undefined) throw refuse('An asset transfer in this group would close out your tokens.')
        if (a.assetSender !== undefined) throw refuse('An asset clawback is not something Qwoop asks for.')
        const toLocker = a.receiver.toString() === lockerAddr
        const optIn = a.receiver.toString() === me && a.amount === 0n
        if (!toLocker && !optIn) throw refuse('A token transfer in this group goes to an address that is not the Qwoop locker.')
        break
      }
      case algosdk.TransactionType.appl: {
        const c = t.applicationCall!
        if (c.onComplete !== algosdk.OnApplicationComplete.NoOpOC) throw refuse('An app call in this group does more than a plain call.')
        if (c.appIndex !== locker) throw refuse('An app call in this group is not to the Qwoop locker.')
        if (c.access.length > 0) throw refuse('An app call in this group carries an access list, which Qwoop never uses.')
        break
      }
      default:
        throw refuse(`Qwoop never asks you to sign a "${t.type}" transaction.`)
    }
  }

  const calls = mine.filter(({ t }) => t.type === algosdk.TransactionType.appl)
  const pays = mine.filter(({ t }) => t.type === algosdk.TransactionType.pay)
  const axfers = mine.filter(({ t }) => t.type === algosdk.TransactionType.axfer)
  const args = (c: { t: algosdk.Transaction }) => c.t.applicationCall!.appArgs
  const signed = new Set(signIndexes)
  /** The transaction an ABI call takes as an argument: right before it in the group, and signed by the user. */
  const before = (i: number, k: number) => (signed.has(i - k) ? txns[i - k] : undefined)

  switch (intent.kind) {
    case 'lock': {
      const lockCalls = calls.filter((c) => eq(args(c)[0], LOCKER_SELECTOR.lock))
      const optIns = calls.filter((c) => eq(args(c)[0], LOCKER_SELECTOR.optIn))
      if (lockCalls.length !== 1 || calls.length !== 1 + optIns.length || optIns.length > 1) throw refuse('This group should hold exactly one lock.')
      const lock = lockCalls[0]!
      const a = args(lock)
      if (argU64(a[1]) !== intent.unlockAt) throw refuse('This lock has a different unlock date than the one shown.')
      const axfer = before(lock.i, 2)
      const box = before(lock.i, 1)
      if (axfer === undefined || axfer.type !== algosdk.TransactionType.axfer || axfer.assetTransfer!.receiver.toString() !== lockerAddr) throw refuse('The tokens of this lock are missing or go elsewhere.')
      if (axfer.assetTransfer!.assetIndex !== intent.asset) throw refuse('This lock is for a different token than the one on screen.')
      if (axfer.assetTransfer!.amount !== intent.amount) throw refuse('This lock is for a different amount than you typed.')
      if (box === undefined || box.type !== algosdk.TransactionType.pay) throw refuse('The deposit for this lock is missing.')
      if (box.payment!.amount > MAX_LOCK_BOX_PAY) throw refuse(`The storage deposit of this lock is ${Number(box.payment!.amount) / 1e6} ALGO, far above what a lock takes.`)
      if (axfers.length !== 1) throw refuse('This group moves more tokens than the lock.')
      let optInPay = 0
      if (optIns.length === 1) {
        const o = optIns[0]!
        if (argU64(args(o)[1]) !== intent.asset) throw refuse('This group opts the locker in to a different token than the one on screen.')
        const p = before(o.i, 1)
        if (p === undefined || p.type !== algosdk.TransactionType.pay) throw refuse('The payment for the locker to hold this token is missing.')
        if (p.payment!.amount > MAX_OPT_IN_PAY) throw refuse(`The locker's holding of this token would cost ${Number(p.payment!.amount) / 1e6} ALGO, far above what it takes.`)
        optInPay = 1
      }
      if (pays.length !== 1 + optInPay) throw refuse('This group pays more than a lock takes.')
      if (opts.assetDecimals === undefined) throw refuse('The token could not be read from the chain to check this lock.')
      if (opts.assetDecimals !== null && opts.assetDecimals !== intent.decimals) throw refuse(`This lock was worked out with ${intent.decimals} decimals, but the token has ${opts.assetDecimals} on chain.`)
      return
    }
    case 'withdrawLock': {
      if (calls.length !== 1 || !eq(args(calls[0]!)[0], LOCKER_SELECTOR.withdraw)) throw refuse('This is not the withdrawal you asked for.')
      if (argU64(args(calls[0]!)[1]) !== intent.lockId) throw refuse('This withdrawal is for another lock.')
      if (pays.length !== 0) throw refuse('A withdrawal should not pay anything.')
      // at most the account's own opt-in to the token coming back (it may have left the token since)
      if (axfers.length > 1) throw refuse('This group moves tokens a withdrawal does not.')
      for (const { t } of axfers) {
        const x = t.assetTransfer!
        if (x.receiver.toString() !== me || x.amount !== 0n || x.assetIndex !== intent.asset) throw refuse('A withdrawal does not send tokens out of your wallet.')
      }
      return
    }
    case 'extendLock': {
      if (calls.length !== 1 || !eq(args(calls[0]!)[0], LOCKER_SELECTOR.extend)) throw refuse('This is not the extension you asked for.')
      const a = args(calls[0]!)
      if (argU64(a[1]) !== intent.lockId) throw refuse('This extension is for another lock.')
      if (argU64(a[2]) !== intent.unlockAt) throw refuse('This extension has a different unlock date than the one shown.')
      if (pays.length !== 0 || axfers.length !== 0) throw refuse('An extension should not pay or move anything.')
      // the lock itself, as its box on chain holds it: the API's lock id alone is not trusted
      const box = opts.lockOnChain
      if (box === undefined) throw refuse('The lock could not be read from the chain to check this extension.')
      if (box === 'missing') throw refuse('This lock does not exist on chain, or it was already withdrawn.')
      if (box !== null) {
        if (box.owner !== me) throw refuse('This extension is for a lock that is not yours.')
        if (box.asset !== intent.asset) throw refuse('This extension is for a lock of a different token than the one on screen.')
        if (box.amount !== intent.amount) throw refuse('This extension is for a lock of a different amount than the one on screen.')
      }
      return
    }
  }
}
