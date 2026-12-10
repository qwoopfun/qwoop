import { isPactSwap, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { KNOWN_APPS, type KnownApps, rewardsAppsOf } from './apps'
import { decodeExact } from './exactTxn'
import { GroupRefused } from './refused'

// re-exported: the tests and older imports read them from here
export { KNOWN_APPS, type KnownApps, parseFactories } from './apps'
export { GroupRefused } from './refused'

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
 *   - pay the Terminal fee (to QwoopBuyback or to the treasury it pays) only next to a Tinyman swap,
 *     and at most 1% of the swap: of the ALGO paid to the pool on a buy, of the swap's minimum ALGO
 *     out on a sell;
 *   - pay referrers (notes qwoop/ref/1, /2, /3) only next to a Tinyman swap, once per level, each at
 *     most its share of the Terminal fee (20%, 3%, 2%), which they count towards; so a referral never
 *     costs more than the fee already allowed, and a compromised API could at most send those shares
 *     elsewhere, never more;
 *   - pay the author of a liked call (note qwoop/call/<post id>) only next to a Tinyman swap, once,
 *     at most 15% of the Terminal fee, which it counts towards too: the like lives in Qwoop's
 *     database, so this is a cap, not a proof (same as the referral levels 2 and 3);
 *   - be a payment, an asset transfer or an app call (no key registration, no asset config/freeze);
 *   - when it trades on Tinyman, trade the token the user picked: every Tinyman call names only that
 *     token's own (token, ALGO) pool, computed here from the Tinyman app id, and every token the user
 *     sends is that token. Without it a compromised API could route the ALGO into a pool of its own;
 *   - when it trades on Pact V2 (a token with no Tinyman pool, mainnet only), call only the one pool
 *     app lib/txGuard.ts checked on chain to be Pact's own pool of (ALGO, that token) (GuardOpts.pactPool),
 *     name no other token and no other app than Pact's vault, and deposit only to that vault.
 * The contract ids are baked into the build (NEXT_PUBLIC_QWOOP_*_APP_ID(S)), so the API cannot change them.
 *
 * And the group as a whole must (GuardOpts):
 *   - carry one group id, the one computed here from the transactions themselves, so what was checked
 *     is what executes together;
 *   - be for the network the site is built for (genesis hash);
 *   - leave unsigned only the sponsor's fee carrier: a 0 ALGO payment to itself, no close, no rekey;
 *   - cost the user at most MAX_USER_FEE in fees;
 *   - do what the user asked (Intent): the one contract method for the button pressed, on the launch
 *     shown, with the amount typed, and a minimum output no lower than the browser's own estimate
 *     from the chain minus the slippage and a small margin. Wallets show app arguments as raw
 *     bytes, so this is the only place a "minOut = 0" or another launch id can be caught.
 */

/** Who the Terminal fee may be paid to: QwoopBuyback's address and the treasury, when the build has them. */
export function feeReceivers(apps: KnownApps): Set<string> {
  const to = new Set<string>()
  if (apps.buyback != null) to.add(algosdk.getApplicationAddress(apps.buyback).toString())
  if (apps.treasury != null && algosdk.isValidAddress(apps.treasury)) to.add(apps.treasury)
  return to
}

/** The most a Terminal fee may be, in bps of the swap (the API charges 100, 1%, since 7 Dec). */
export const MAX_TERMINAL_FEE_BPS = 100n
/** Each referral level's most, in bps of the whole Terminal fee (apps/api/src/referrals.ts). */
export const REF_LEVEL_BPS: readonly bigint[] = [2_000n, 300n, 200n]

/** The most the author of a liked call may get, in bps of the whole Terminal fee (apps/api/src/callRewards.ts). */
export const CALL_AUTHOR_BPS = 1_500n

/** Whether a payment's note is a call author's share (qwoop/call/<post id>). */
export function isCallNote(note: Uint8Array | undefined): boolean {
  if (note === undefined || note.length !== 47) return false
  return /^qwoop\/call\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(new TextDecoder().decode(note))
}

/** The referral level a payment's note names (qwoop/ref/1..3), or null. */
export function refLevelOf(note: Uint8Array | undefined): number | null {
  if (note === undefined || note.length !== 11) return null
  const m = /^qwoop\/ref\/([123])$/.exec(new TextDecoder().decode(note))
  return m === null ? null : Number(m[1])
}

/**
 * The most a user pays in fees for one group (the API's fee is a few thousandths of an ALGO). It
 * also covers the op-up a launch with a first buy needs: the factory quotes that buy with an inner
 * op-up call paid from the group's fee credit, so such a launch pays one minimum fee more (3 instead
 * of 2, plus 2 per transaction the user signs with a Falcon account).
 */
export const MAX_USER_FEE = 100_000n
/**
 * The most a first trade or deposit adds for a box's minimum balance: the factory's holder box is
 * ~0.02 ALGO, and qwoop-factory/2's Window deposit box 0.0257 ALGO (depositBoxMbr).
 */
export const MAX_BOX_MBR = 100_000n
/**
 * The most a launch costs above the creator's first buy: the factory's launchCost(creatorBuy) is the
 * 10 ALGO fee, the asset's and the curve box's minimum balances (~0.17 ALGO), and the first buy itself
 * (no holder box: its tokens are counted in the curve box). The rest is room for the network raising
 * its minimum balances.
 */
export const MAX_LAUNCH_OVER_BUY = 11_000_000n

/** What the user asked for, from the button they pressed (never from the API's answer). */
export type Intent =
  | { kind: 'deposit'; factory: bigint; launchId: bigint; amount: bigint }
  | { kind: 'curveBuy'; factory: bigint; launchId: bigint; algoIn: bigint; minOutFloor: bigint }
  | { kind: 'curveSell'; factory: bigint; launchId: bigint; tokensIn: bigint; minOutFloor: bigint }
  | { kind: 'claimWindow' | 'claimTokens' | 'claimCreatorFees'; factory: bigint; launchId: bigint }
  /**
   * creatorBuy: the first buy the creator typed, gross microAlgo (0: none), bought in the launch call before the Window.
   * name, unitName, url, metadataHash: what the form sent, as the API reads it (name and ticker trimmed); the
   * ASA keeps them for good (it has no manager), so they must be exactly these. note: the About as the
   * shared thesis note (absent when there is none).
   */
  | { kind: 'launch'; creatorBuy: bigint; name: string; unitName: string; url: string; metadataHash: Uint8Array; note?: Uint8Array }
  | { kind: 'claimRewards' }
  | { kind: 'poolBuy'; algoIn: bigint; minOutFloor: bigint }
  | { kind: 'poolSell'; tokensIn: bigint; minOutFloor: bigint }

export interface GuardOpts {
  intent?: Intent
  /**
   * The Pact V2 pool app of the chosen token, as lib/txGuard.ts checked it on chain (creator, factory,
   * vault, pair, weights, fee). Without it no Pact call passes: it is an app the guard does not know.
   */
  pactPool?: bigint
  /** base64 genesis hash every transaction must carry; undefined on LocalNet. */
  genesisHash?: string
}

const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
/**
 * The factory methods a user signs through Qwoop. Every factory version has them with these exact
 * signatures (qwoop-factory/1.1 and /2: only getCurve and the new read-only views differ, and nobody
 * signs those), so one table checks a group for any factory; a test compares it with each ARC-56.
 */
export const FACTORY_SIGNED_METHODS = {
  launch: 'launch(pay,string,string,string,byte[32],uint64)uint64',
  deposit: 'deposit(pay,uint64)uint64',
  claimWindow: 'claimWindow(uint64,address)uint64',
  buy: 'buy(pay,uint64,uint64)uint64',
  sell: 'sell(uint64,uint64,uint64)uint64',
  claimTokens: 'claimTokens(uint64,address)uint64',
  claimCreatorFees: 'claimCreatorFees(uint64)uint64',
} as const
const SELECTOR = {
  launch: sel(FACTORY_SIGNED_METHODS.launch),
  deposit: sel(FACTORY_SIGNED_METHODS.deposit),
  claimWindow: sel(FACTORY_SIGNED_METHODS.claimWindow),
  buy: sel(FACTORY_SIGNED_METHODS.buy),
  sell: sel(FACTORY_SIGNED_METHODS.sell),
  claimTokens: sel(FACTORY_SIGNED_METHODS.claimTokens),
  claimCreatorFees: sel(FACTORY_SIGNED_METHODS.claimCreatorFees),
  rewardsClaim: sel('claim(address,uint64,byte[])uint64'),
}
const ABI_STRING = algosdk.ABIType.from('string')
const eq = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((v, i) => v === b[i])
const argU64 = (a: Uint8Array | undefined): bigint | null => (a !== undefined && a.length === 8 ? algosdk.bytesToBigInt(a) : null)
const argAddr = (a: Uint8Array | undefined): string | null => (a !== undefined && a.length === 32 ? new algosdk.Address(a).toString() : null)
const b64ToBytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/** The floor a minimum output may not go under: the estimate, less the slippage and a 3% margin for the price moving. */
export function minOutFloor(estimate: bigint, slippageBps: number): bigint {
  const keep = 10_000n - BigInt(Math.max(0, Math.min(9_000, Math.round(slippageBps)))) - 300n
  const f = keep > 0n ? (estimate * keep) / 10_000n : 0n
  return f > 0n ? f : 1n
}

const ALGOD_REFUSE = (what: string) => new GroupRefused(`${what} Nothing was sent.`)

/** The address of the Tinyman v2 pool of (asset, ALGO). */
export function tinymanPool(tinyman: bigint, assetId: bigint): string {
  return new algosdk.LogicSigAccount(poolProgram(tinyman, assetId)).address().toString()
}

/**
 * Throws GroupRefused with a plain reason when a transaction the user would sign breaks a rule above.
 * `requireIds`: refuse when the build has no factory id (on mainnet the ids must be there).
 * `assetId`: the token the user chose to trade; a group with a Tinyman call is refused without it.
 */
export function checkGroup(blobs: Uint8Array[], signIndexes: number[], me: string, apps: KnownApps = KNOWN_APPS, requireIds = false, assetId?: bigint, opts: GuardOpts = {}): void {
  const txns = blobs.map((b) => {
    const t = decodeExact(b)
    if (t === null) throw new GroupRefused('A transaction in this group is not written the standard way, so your wallet could read it differently than this check did. Nothing was sent.')
    return t
  })
  checkWhole(txns, signIndexes, me, opts.genesisHash)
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
  // a Pact call goes only to the pool txGuard checked, names only the token and Pact's vault
  const pact = apps.pact ?? null
  const pactPool = pact !== null ? opts.pactPool : undefined
  if (pactPool !== undefined) {
    if (assetId === undefined) throw new GroupRefused('This trade goes through Pact, but the site does not know which token it is for. Nothing was sent.')
    for (const t of txns) {
      const c = t.applicationCall
      if (t.type !== algosdk.TransactionType.appl || c?.appIndex !== pactPool) continue
      if (c.foreignAssets.some((a) => a !== assetId)) throw new GroupRefused('This trade names a different token than the one you picked. Nothing was sent.')
      if (c.foreignApps.some((a) => a !== pact!.vault)) throw new GroupRefused("This Pact trade names an app that is not Pact's vault. Nothing was sent.")
    }
  }
  const knownApps = [...apps.factories, ...rewardsAppsOf(apps), apps.tinyman, ...(pactPool !== undefined ? [pactPool] : [])].filter((a): a is bigint => a !== null)
  if (requireIds && (apps.factories.length === 0 || apps.tinyman === null || apps.buyback == null)) throw new GroupRefused('This site was built without the contract ids, so it cannot check what you sign. Nothing was sent.')
  const checkApps = knownApps.length > 0

  // accounts a Tinyman call names (the pool), and the known apps' own addresses
  const allowed = new Set<string>([me])
  for (const a of knownApps) allowed.add(algosdk.getApplicationAddress(a).toString())
  const pools = new Set<string>()
  let swapMinOut: bigint | null = null
  // a Pact swap's deposit goes to the vault, which pays the output
  if (pactPool !== undefined) {
    allowed.add(pact!.vaultAddress)
    pools.add(pact!.vaultAddress)
  }
  for (const t of txns) {
    const call = t.applicationCall
    if (t.type === algosdk.TransactionType.appl && call && pactPool !== undefined && call.appIndex === pactPool && isPactSwap(call.appArgs)) swapMinOut = argU64(call.appArgs[1])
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
  const feeTo = feeReceivers(apps)
  let feeCap = 0n
  if (feeTo.size > 0 && swapMinOut !== null) {
    const toPool = txns.filter((t) => t.type === algosdk.TransactionType.pay && t.sender.toString() === me && pools.has(t.payment!.receiver.toString())).reduce((s, t) => s + t.payment!.amount, 0n)
    const sell = txns.some((t) => t.type === algosdk.TransactionType.axfer && t.sender.toString() === me && pools.has(t.assetTransfer!.receiver.toString()))
    // a buy: at most 1% of all the ALGO the trade takes (pool + fee), i.e. fee <= toPool * 1% / 99%;
    // a sell: at most 1% of the least ALGO the swap pays out
    feeCap = toPool > 0n ? (toPool * MAX_TERMINAL_FEE_BPS) / (10_000n - MAX_TERMINAL_FEE_BPS) : sell ? (swapMinOut * MAX_TERMINAL_FEE_BPS) / 10_000n : 0n
  }
  let feePaid = 0n
  const refPaid = new Map<number, bigint>()
  let callPaid: bigint | null = null

  for (const i of signIndexes) {
    const t = txns[i]
    if (t === undefined) throw new GroupRefused('The wallet was asked to sign a transaction that is not in the group.')
    if (t.sender.toString() !== me) throw new GroupRefused('A transaction in this group is not from your account. Nothing was sent.')
    if (t.rekeyTo !== undefined) throw new GroupRefused('A transaction in this group would hand control of your account to another key. Nothing was sent.')
    switch (t.type) {
      case algosdk.TransactionType.pay: {
        const p = t.payment!
        if (p.closeRemainderTo !== undefined) throw new GroupRefused('A payment in this group would empty your account. Nothing was sent.')
        if (feeTo.has(p.receiver.toString())) {
          feePaid += p.amount
          if (feePaid > feeCap) throw new GroupRefused('The Qwoop fee in this group is above 1% of the trade. Nothing was sent.')
          break
        }
        const level = refLevelOf(t.note)
        if (level !== null && feeTo.size > 0 && swapMinOut !== null) {
          if (refPaid.has(level)) throw new GroupRefused('This group pays the same referral level twice. Nothing was sent.')
          refPaid.set(level, p.amount)
          feePaid += p.amount
          if (feePaid > feeCap) throw new GroupRefused('The Qwoop fee in this group is above 1% of the trade. Nothing was sent.')
          break
        }
        if (isCallNote(t.note) && feeTo.size > 0 && swapMinOut !== null) {
          if (callPaid !== null) throw new GroupRefused('This group pays a call author twice. Nothing was sent.')
          callPaid = p.amount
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
        // the access list (al) names apps, assets and accounts the rules above never look at; the API never writes one
        if (c.access.length > 0) throw new GroupRefused('An app call in this group carries an access list, which Qwoop never uses. Nothing was sent.')
        break
      }
      default:
        throw new GroupRefused(`Qwoop never asks you to sign a "${t.type}" transaction. Nothing was sent.`)
    }
  }
  // each referral level at most its share of the whole fee (the fee payment plus the referrals)
  for (const [level, amount] of refPaid) {
    if (amount * 10_000n > feePaid * REF_LEVEL_BPS[level - 1]!) throw new GroupRefused('A referral payment in this group is above its share of the Qwoop fee. Nothing was sent.')
  }
  if (callPaid !== null && callPaid * 10_000n > feePaid * CALL_AUTHOR_BPS) throw new GroupRefused("The call author's payment in this group is above its share of the Qwoop fee. Nothing was sent.")
  if (opts.intent) checkIntent(txns, signIndexes, me, apps, opts.intent, assetId, pactPool)
}

/** Group id, network, unsigned transactions and the total fee: rules for any group, whatever it does. */
export function checkWhole(txns: algosdk.Transaction[], signIndexes: number[], me: string, genesisHash: string | undefined): void {
  if (txns.length === 0) throw new GroupRefused('The group is empty. Nothing was sent.')
  // a lone transaction may carry no group id but its own: one of a hidden larger group would run atomically with transactions the guard never saw
  const lone = txns[0]!.group
  if (txns.length > 1 || (lone !== undefined && lone.length > 0)) {
    const stripped = txns.map((t) => {
      const m = t.toEncodingData()
      m.delete('grp')
      return algosdk.Transaction.fromEncodingData(m)
    })
    const gid = algosdk.computeGroupID(stripped)
    if (txns.some((t) => !eq(t.group, gid))) throw new GroupRefused('The transactions of this trade are not bound together as one group, so they could run apart. Nothing was sent.')
  }
  if (genesisHash !== undefined) {
    const want = b64ToBytes(genesisHash)
    if (txns.some((t) => !eq(t.genesisHash, want))) throw new GroupRefused('This group is for another Algorand network than this site. Nothing was sent.')
  }
  const signing = new Set(signIndexes)
  let fees = 0n
  let carriers = 0
  txns.forEach((t, i) => {
    if (signing.has(i)) {
      fees += t.fee
      return
    }
    // the only transaction someone else signs: the sponsor's 0 ALGO fee carrier, to itself
    const p = t.payment
    const ok = t.type === algosdk.TransactionType.pay && p !== undefined && p.amount === 0n && p.receiver.toString() === t.sender.toString() && p.closeRemainderTo === undefined && t.rekeyTo === undefined && t.sender.toString() !== me
    if (!ok) throw new GroupRefused('This group holds a transaction from another account that is not the fee sponsor. Nothing was sent.')
    if (++carriers > 1) throw new GroupRefused('This group holds more than one fee carrier. Nothing was sent.')
  })
  if (fees > MAX_USER_FEE) throw new GroupRefused(`The network fee in this group is ${Number(fees) / 1e6} ALGO, far above what a trade costs. Nothing was sent.`)
}

/** The group does what the user asked: the right method, launch, amount and minimum output. */
function checkIntent(txns: algosdk.Transaction[], signIndexes: number[], me: string, apps: KnownApps, intent: Intent, assetId: bigint | undefined, pactPool?: bigint): void {
  const mine = signIndexes.map((i) => ({ i, t: txns[i]! }))
  const isFactory = (a: bigint) => apps.factories.includes(a)
  const calls = mine.filter(({ t }) => t.type === algosdk.TransactionType.appl)
  const tinymanCalls = txns.filter((t) => t.type === algosdk.TransactionType.appl && apps.tinyman !== null && t.applicationCall!.appIndex === apps.tinyman)
  const pactCalls = txns.filter((t) => t.type === algosdk.TransactionType.appl && pactPool !== undefined && t.applicationCall!.appIndex === pactPool)
  const rewardsApps = rewardsAppsOf(apps)
  const ownCalls = calls.filter(({ t }) => isFactory(t.applicationCall!.appIndex) || rewardsApps.includes(t.applicationCall!.appIndex))
  const feeTo = feeReceivers(apps)
  // ALGO that leaves the account, and token transfers other than an opt-in
  const paid = mine.filter(({ t }) => t.type === algosdk.TransactionType.pay && t.payment!.receiver.toString() !== me)
  const algoOut = paid.reduce((s, { t }) => s + t.payment!.amount, 0n)
  const sends = mine.filter(({ t }) => t.type === algosdk.TransactionType.axfer && !(t.assetTransfer!.amount === 0n && t.assetTransfer!.receiver.toString() === me))

  const pool = intent.kind === 'poolBuy' || intent.kind === 'poolSell'
  if (pool) {
    if (tinymanCalls.length + pactCalls.length !== 1 || calls.length !== 1 || ownCalls.length !== 0) throw new GroupRefused('This trade should be exactly one swap, on Tinyman or Pact. Nothing was sent.')
    let minOut: bigint | null
    if (tinymanCalls.length === 1) {
      const a = tinymanCalls[0]!.applicationCall!.appArgs
      minOut = argU64(a[2])
      if (a.length < 3 || new TextDecoder().decode(a[0]) !== 'swap' || new TextDecoder().decode(a[1]) !== 'fixed-input' || minOut === null) throw new GroupRefused('The Tinyman call in this group is not a plain swap. Nothing was sent.')
    } else {
      const a = pactCalls[0]!.applicationCall!.appArgs
      minOut = argU64(a[1])
      if (!isPactSwap(a) || a.length !== 2 || minOut === null) throw new GroupRefused('The Pact call in this group is not a plain swap. Nothing was sent.')
    }
    if (minOut < intent.minOutFloor) throw new GroupRefused('The minimum you would get back is far below the price on chain right now. Nothing was sent; check the quote and try again.')
    if (intent.kind === 'poolBuy') {
      if (algoOut !== intent.algoIn) throw new GroupRefused(`This trade would take ${Number(algoOut) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed. Nothing was sent.`)
      if (sends.length !== 0) throw new GroupRefused('A buy does not send tokens. Nothing was sent.')
    } else {
      if (sends.length !== 1 || sends[0]!.t.assetTransfer!.amount !== intent.tokensIn || (assetId !== undefined && sends[0]!.t.assetTransfer!.assetIndex !== assetId)) throw new GroupRefused('This trade would send a different amount of tokens than you typed. Nothing was sent.')
      if (paid.some(({ t }) => !feeTo.has(t.payment!.receiver.toString()) && refLevelOf(t.note) === null && !isCallNote(t.note))) throw new GroupRefused('A sell pays only the Qwoop fee. Nothing was sent.')
    }
    return
  }

  if (tinymanCalls.length !== 0 || pactCalls.length !== 0) throw new GroupRefused('This action should not touch a pool. Nothing was sent.')
  // a rebate claim: one claim per rewards app that owes the account something (each factory pays its
  // own), every one to a different rewards app, every one paying this account, nothing else
  if (intent.kind === 'claimRewards') {
    if (ownCalls.length === 0 || ownCalls.length !== calls.length) throw new GroupRefused('This group should hold only rebate claims. Nothing was sent.')
    if (new Set(ownCalls.map(({ t }) => t.applicationCall!.appIndex)).size !== ownCalls.length) throw new GroupRefused('This group claims twice from the same app. Nothing was sent.')
    if (algoOut !== 0n) throw new GroupRefused('A rebate claim should not pay anything. Nothing was sent.')
    if (sends.length !== 0) throw new GroupRefused('This action should not send any tokens out of your wallet. Nothing was sent.')
    // it takes no token, so it opts in to none: an opt-in would lock ALGO and add an unknown token
    if (mine.some(({ t }) => t.type === algosdk.TransactionType.axfer)) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
    for (const { t } of ownCalls) {
      const c = t.applicationCall!
      if (!rewardsApps.includes(c.appIndex) || !eq(c.appArgs[0], SELECTOR.rewardsClaim)) throw ALGOD_REFUSE('This is not the rebate claim you asked for.')
      if (argAddr(c.appArgs[1]) !== me) throw ALGOD_REFUSE('This claim pays another account.')
    }
    return
  }
  if (ownCalls.length !== 1 || calls.length !== 1) throw new GroupRefused('This group should hold exactly one call to a Qwoop contract. Nothing was sent.')
  const call = ownCalls[0]!
  const c = call.t.applicationCall!
  const a = c.appArgs
  const onFactory = (want: { factory: bigint; launchId: bigint }) => {
    if (c.appIndex !== want.factory) throw new GroupRefused('This call goes to another Qwoop factory than the launch you are on. Nothing was sent.')
    if (argU64(a[1]) !== want.launchId) throw new GroupRefused('This call is for another launch than the one on screen. Nothing was sent.')
  }
  // the payment an ABI call takes as its first argument: the transaction right before it, to the factory
  const payArg = () => {
    const p = txns[call.i - 1]
    if (p === undefined || p.type !== algosdk.TransactionType.pay || p.sender.toString() !== me || p.payment!.receiver.toString() !== algosdk.getApplicationAddress(c.appIndex).toString()) throw new GroupRefused('The payment for this call is missing or goes elsewhere. Nothing was sent.')
    if (paid.length !== 1) throw new GroupRefused('This group pays more than once. Nothing was sent.')
    return p.payment!.amount
  }
  const noPay = () => {
    if (algoOut !== 0n) throw new GroupRefused('This action should not pay anything. Nothing was sent.')
  }
  if (sends.length !== 0) throw new GroupRefused('This action should not send any tokens out of your wallet. Nothing was sent.')
  // a launch takes no token, so it opts in to none (the API builds no opt-in for it):
  // an opt-in here would lock ALGO in a minimum balance and put an unknown token in the wallet
  if (intent.kind === 'launch' && mine.some(({ t }) => t.type === algosdk.TransactionType.axfer)) {
    throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
  }
  switch (intent.kind) {
    case 'deposit': {
      if (!eq(a[0], SELECTOR.deposit)) throw ALGOD_REFUSE('This is not the Window deposit you asked for.')
      onFactory(intent)
      const amt = payArg()
      if (amt < intent.amount || amt > intent.amount + MAX_BOX_MBR) throw ALGOD_REFUSE(`This deposit would take ${Number(amt) / 1e6} ALGO, not the ${Number(intent.amount) / 1e6} you typed.`)
      return
    }
    case 'curveBuy': {
      if (!eq(a[0], SELECTOR.buy)) throw ALGOD_REFUSE('This is not the buy you asked for.')
      onFactory(intent)
      const amt = payArg()
      if (amt < intent.algoIn || amt > intent.algoIn + MAX_BOX_MBR) throw ALGOD_REFUSE(`This buy would take ${Number(amt) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed.`)
      const minOut = argU64(a[2])
      if (minOut === null || minOut < intent.minOutFloor) throw ALGOD_REFUSE('The minimum you would get back is far below the price on chain right now. Check the quote and try again.')
      return
    }
    case 'curveSell': {
      if (!eq(a[0], SELECTOR.sell)) throw ALGOD_REFUSE('This is not the sell you asked for.')
      onFactory(intent)
      noPay()
      if (argU64(a[2]) !== intent.tokensIn) throw ALGOD_REFUSE('This sell is for a different amount of tokens than you typed.')
      const minOut = argU64(a[3])
      if (minOut === null || minOut < intent.minOutFloor) throw ALGOD_REFUSE('The minimum you would get back is far below the price on chain right now. Check the quote and try again.')
      return
    }
    case 'claimWindow':
    case 'claimTokens': {
      if (!eq(a[0], SELECTOR[intent.kind])) throw ALGOD_REFUSE('This is not the claim you asked for.')
      onFactory(intent)
      noPay()
      if (argAddr(a[2]) !== me) throw ALGOD_REFUSE('This claim is for another account.')
      return
    }
    case 'claimCreatorFees': {
      if (!eq(a[0], SELECTOR.claimCreatorFees)) throw ALGOD_REFUSE('This is not the claim you asked for.')
      onFactory(intent)
      noPay()
      return
    }
    case 'launch': {
      if (!isFactory(c.appIndex) || !eq(a[0], SELECTOR.launch)) throw ALGOD_REFUSE('This is not the launch you asked for.')
      // new launches go on the newest factory (the list is oldest first): an older one may be the version a fix replaced
      if (c.appIndex !== apps.factories.at(-1)) throw ALGOD_REFUSE('This launch goes to an older Qwoop factory, not the current one.')
      if (argU64(a[5]) !== intent.creatorBuy) throw ALGOD_REFUSE('This launch has a different first buy than you typed.')
      // byte for byte the ABI strings the API encodes: the ASA keeps them for good
      if (!eq(a[1], ABI_STRING.encode(intent.name))) throw ALGOD_REFUSE('This launch has a different name than you typed.')
      if (!eq(a[2], ABI_STRING.encode(intent.unitName))) throw ALGOD_REFUSE('This launch has a different ticker than you typed.')
      if (!eq(a[3], ABI_STRING.encode(intent.url))) throw ALGOD_REFUSE('This launch has a different image link than you typed.')
      if (!eq(a[4], intent.metadataHash)) throw ALGOD_REFUSE('This launch has a different image hash than the image you picked.')
      if (!eq(call.t.note ?? new Uint8Array(), intent.note ?? new Uint8Array())) throw ALGOD_REFUSE('This launch carries a different note than your About.')
      const amt = payArg()
      if (amt > intent.creatorBuy + MAX_LAUNCH_OVER_BUY) throw ALGOD_REFUSE(`This launch would cost ${Number(amt) / 1e6} ALGO, more than the fee and your first buy.`)
      return
    }
  }
}
