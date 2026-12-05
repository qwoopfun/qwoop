import { poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'

/**
 * The wallet's last line of defence: before anything goes to the wallet, the browser checks the
 * group the API built. The API already rejects any signed transaction that differs from what it
 * built (apps/api/src/routes/tx.ts), but that protects against a tampered client, not against a
 * compromised API or a hijacked API address. So every transaction the user is asked to sign must:
 *   - be sent by the connected account;
 *   - never rekey it, close it out or close out an asset (no rekeyTo, closeRemainderTo, assetCloseTo);
 *   - call only Qwoop's own contracts (any of its factories, the rewards app) or the Tinyman v2 app, with NoOp;
 *   - pay or send assets only to the account itself (opt-ins), to those apps' addresses, or to the
 *     pool account a Tinyman call in the same group names;
 *   - pay QwoopBuyback (the Terminal fee) only next to a Tinyman swap, and at most 1% of the swap:
 *     of the ALGO paid to the pool on a buy, of the swap's minimum ALGO out on a sell;
 *   - be a payment, an asset transfer or an app call (no key registration, no asset config/freeze);
 *   - when it trades on Tinyman, trade the token the user picked: every Tinyman call names only that
 *     token's own (token, ALGO) pool, computed here from the Tinyman app id, and every token the user
 *     sends is that token. Without it a compromised API could route the ALGO into a pool of its own.
 * The contract ids are baked into the build (NEXT_PUBLIC_QWOOP_*_APP_ID(S)), so the API cannot change them.
 */
export interface KnownApps {
  /**
   * Every QwoopFactory version, oldest first (the contracts are immutable: a fix is a new factory
   * next to the old one, which keeps trading). Empty when the build has no factory id.
   */
  factories: readonly bigint[]
  rewards: bigint | null
  tinyman: bigint | null
  /** QwoopBuyback, which the Terminal fee is paid to (no calls to it are signed through Qwoop). */
  buyback?: bigint | null
}

/** The most a Terminal fee may be, in bps of the swap (the API charges 50). */
export const MAX_TERMINAL_FEE_BPS = 100n

const id = (v: string | undefined): bigint | null => {
  const t = v?.trim()
  return t !== undefined && /^\d{1,20}$/.test(t) && BigInt(t) > 0n ? BigInt(t) : null
}

/**
 * NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS (comma-separated, oldest first), or else the older single
 * NEXT_PUBLIC_QWOOP_FACTORY_APP_ID. A list with an entry that is not an app id counts as no id at
 * all: the check then fails closed (on mainnet it refuses to sign) instead of trusting part of it.
 */
export function parseFactories(list: string | undefined, single: string | undefined): bigint[] {
  if (list !== undefined && list.trim() !== '') {
    const ids = list.split(',').map(id)
    return ids.every((v): v is bigint => v !== null) ? ids : []
  }
  const one = id(single)
  return one === null ? [] : [one]
}

export const KNOWN_APPS: KnownApps = {
  // literal names: Next.js inlines only process.env.NEXT_PUBLIC_* written out in full
  factories: parseFactories(process.env.NEXT_PUBLIC_QWOOP_FACTORY_APP_IDS, process.env.NEXT_PUBLIC_QWOOP_FACTORY_APP_ID),
  rewards: id(process.env.NEXT_PUBLIC_QWOOP_REWARDS_APP_ID),
  tinyman: id(process.env.NEXT_PUBLIC_QWOOP_TINYMAN_APP_ID),
  buyback: id(process.env.NEXT_PUBLIC_QWOOP_BUYBACK_APP_ID),
}

export class GroupRefused extends Error {}

/** The address of the Tinyman v2 pool of (asset, ALGO). */
export function tinymanPool(tinyman: bigint, assetId: bigint): string {
  return new algosdk.LogicSigAccount(poolProgram(tinyman, assetId)).address().toString()
}

/**
 * Throws GroupRefused with a plain reason when a transaction the user would sign breaks a rule above.
 * `requireIds`: refuse when the build has no factory id (on mainnet the ids must be there).
 * `assetId`: the token the user chose to trade; a group with a Tinyman call is refused without it.
 */
export function checkGroup(blobs: Uint8Array[], signIndexes: number[], me: string, apps: KnownApps = KNOWN_APPS, requireIds = false, assetId?: bigint): void {
  const txns = blobs.map((b) => algosdk.decodeUnsignedTransaction(b))
  // a Tinyman call trades only the chosen token, on its own pool (the pool is computed, never taken from the group)
  if (apps.tinyman !== null) {
    const tinyman = apps.tinyman
    const calls = txns.filter((t) => t.type === algosdk.TransactionType.appl && t.applicationCall?.appIndex === tinyman)
    if (calls.length > 0) {
      if (assetId === undefined) throw new GroupRefused('This trade goes through Tinyman, but the site does not know which token it is for. Nothing was sent.')
      const own = tinymanPool(tinyman, assetId)
      for (const t of calls) {
        const c = t.applicationCall!
        if (c.accounts.some((a) => a.toString() !== own)) throw new GroupRefused("This trade would go through a pool that is not the token's own Tinyman pool. Nothing was sent.")
        if (c.foreignAssets.some((a) => a !== assetId && a !== 0n)) throw new GroupRefused('This trade names a different token than the one you picked. Nothing was sent.')
      }
    }
  }
  const knownApps = [...apps.factories, apps.rewards, apps.tinyman].filter((a): a is bigint => a !== null)
  if (requireIds && apps.factories.length === 0) throw new GroupRefused('This site was built without the contract ids, so it cannot check what you sign. Nothing was sent.')
  const checkApps = knownApps.length > 0

  // accounts a Tinyman call names (the pool), and the known apps' own addresses
  const allowed = new Set<string>([me])
  for (const a of knownApps) allowed.add(algosdk.getApplicationAddress(a).toString())
  const pools = new Set<string>()
  let swapMinOut: bigint | null = null
  for (const t of txns) {
    const call = t.applicationCall
    if (t.type === algosdk.TransactionType.appl && call && apps.tinyman !== null && call.appIndex === apps.tinyman) {
      for (const acct of call.accounts) {
        allowed.add(acct.toString())
        pools.add(acct.toString())
      }
      const a = call.appArgs
      if (a.length >= 3 && new TextDecoder().decode(a[0]) === 'swap' && a[2]!.length === 8) swapMinOut = algosdk.bytesToBigInt(a[2]!)
    }
  }
  // the Terminal fee: its cap is read from the swap in the same group, never from the API's quote
  const buybackAddr = apps.buyback != null ? algosdk.getApplicationAddress(apps.buyback).toString() : null
  let feeCap = 0n
  if (buybackAddr !== null && swapMinOut !== null) {
    const toPool = txns.filter((t) => t.type === algosdk.TransactionType.pay && t.sender.toString() === me && pools.has(t.payment!.receiver.toString())).reduce((s, t) => s + t.payment!.amount, 0n)
    const sell = txns.some((t) => t.type === algosdk.TransactionType.axfer && t.sender.toString() === me && pools.has(t.assetTransfer!.receiver.toString()))
    feeCap = ((toPool > 0n ? toPool : sell ? swapMinOut : 0n) * MAX_TERMINAL_FEE_BPS) / 10_000n
  }
  let feePaid = 0n

  for (const i of signIndexes) {
    const t = txns[i]
    if (t === undefined) throw new GroupRefused('The wallet was asked to sign a transaction that is not in the group.')
    if (t.sender.toString() !== me) throw new GroupRefused('A transaction in this group is not from your account. Nothing was sent.')
    if (t.rekeyTo !== undefined) throw new GroupRefused('A transaction in this group would hand control of your account to another key. Nothing was sent.')
    switch (t.type) {
      case algosdk.TransactionType.pay: {
        const p = t.payment!
        if (p.closeRemainderTo !== undefined) throw new GroupRefused('A payment in this group would empty your account. Nothing was sent.')
        if (buybackAddr !== null && p.receiver.toString() === buybackAddr) {
          feePaid += p.amount
          if (feePaid > feeCap) throw new GroupRefused('The Qwoop fee in this group is above 1% of the trade. Nothing was sent.')
          break
        }
        if (checkApps && !allowed.has(p.receiver.toString())) throw new GroupRefused('A payment in this group goes to an address that is not a Qwoop or Tinyman contract. Nothing was sent.')
        break
      }
      case algosdk.TransactionType.axfer: {
        const a = t.assetTransfer!
        if (a.closeRemainderTo !== undefined) throw new GroupRefused('An asset transfer in this group would close out your tokens. Nothing was sent.')
        if (a.assetSender !== undefined) throw new GroupRefused('An asset clawback is not something Qwoop asks for. Nothing was sent.')
        if (assetId !== undefined && a.assetIndex !== assetId) throw new GroupRefused('A token transfer in this group is for a different token than the one you picked. Nothing was sent.')
        if (checkApps && !allowed.has(a.receiver.toString())) throw new GroupRefused('A token transfer in this group goes to an address that is not a Qwoop or Tinyman contract. Nothing was sent.')
        break
      }
      case algosdk.TransactionType.appl: {
        const c = t.applicationCall!
        if (c.onComplete !== algosdk.OnApplicationComplete.NoOpOC) throw new GroupRefused('An app call in this group does more than a plain call. Nothing was sent.')
        if (checkApps && !knownApps.includes(c.appIndex)) throw new GroupRefused('An app call in this group is not to a Qwoop or Tinyman contract. Nothing was sent.')
        break
      }
      default:
        throw new GroupRefused(`Qwoop never asks you to sign a "${t.type}" transaction. Nothing was sent.`)
    }
  }
}
