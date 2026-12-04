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
 *   - be a payment, an asset transfer or an app call (no key registration, no asset config/freeze).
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
}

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
}

export class GroupRefused extends Error {}

/**
 * Throws GroupRefused with a plain reason when a transaction the user would sign breaks a rule above.
 * `requireIds`: refuse when the build has no factory id (on mainnet the ids must be there).
 */
export function checkGroup(blobs: Uint8Array[], signIndexes: number[], me: string, apps: KnownApps = KNOWN_APPS, requireIds = false): void {
  const txns = blobs.map((b) => algosdk.decodeUnsignedTransaction(b))
  const knownApps = [...apps.factories, apps.rewards, apps.tinyman].filter((a): a is bigint => a !== null)
  if (requireIds && apps.factories.length === 0) throw new GroupRefused('This site was built without the contract ids, so it cannot check what you sign. Nothing was sent.')
  const checkApps = knownApps.length > 0

  // accounts a Tinyman call names (the pool), and the known apps' own addresses
  const allowed = new Set<string>([me])
  for (const a of knownApps) allowed.add(algosdk.getApplicationAddress(a).toString())
  for (const t of txns) {
    const call = t.applicationCall
    if (t.type === algosdk.TransactionType.appl && call && apps.tinyman !== null && call.appIndex === apps.tinyman) {
      for (const acct of call.accounts) allowed.add(acct.toString())
    }
  }

  for (const i of signIndexes) {
    const t = txns[i]
    if (t === undefined) throw new GroupRefused('The wallet was asked to sign a transaction that is not in the group.')
    if (t.sender.toString() !== me) throw new GroupRefused('A transaction in this group is not from your account. Nothing was sent.')
    if (t.rekeyTo !== undefined) throw new GroupRefused('A transaction in this group would hand control of your account to another key. Nothing was sent.')
    switch (t.type) {
      case algosdk.TransactionType.pay: {
        const p = t.payment!
        if (p.closeRemainderTo !== undefined) throw new GroupRefused('A payment in this group would empty your account. Nothing was sent.')
        if (checkApps && !allowed.has(p.receiver.toString())) throw new GroupRefused('A payment in this group goes to an address that is not a Qwoop or Tinyman contract. Nothing was sent.')
        break
      }
      case algosdk.TransactionType.axfer: {
        const a = t.assetTransfer!
        if (a.closeRemainderTo !== undefined) throw new GroupRefused('An asset transfer in this group would close out your tokens. Nothing was sent.')
        if (a.assetSender !== undefined) throw new GroupRefused('An asset clawback is not something Qwoop asks for. Nothing was sent.')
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
