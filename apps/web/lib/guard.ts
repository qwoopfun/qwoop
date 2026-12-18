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
 *     and at most 1% of the swap: of the ALGO paid to the pool on a buy, of the ALGO the swap pays out
 *     on a sell, as the browser prices it from the chain (sellFeeBase);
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
 *   - be valid only for a short window that starts now (checkValidity): at most MAX_VALIDITY_ROUNDS
 *     rounds, starting no later than a few rounds after the round the browser read from a public node,
 *     and not already over; no lease. The signatures go to the API (api.submit), so a compromised API
 *     could otherwise keep them and send the group much later, when the price suits it;
 *   - cost the user at most MAX_USER_FEE in fees, and at most maxUserFee for what the button does;
 *   - do what the user asked (Intent): the one contract method for the button pressed, on the launch
 *     shown, with the amount typed, and a minimum output no lower than the browser's own estimate
 *     from the chain minus the slippage and a small margin. Wallets show app arguments as raw
 *     bytes, so this is the only place a "minOut = 0" or another launch id can be caught;
 *   - on a pool trade, put exactly one input into the swap (the ALGO or the tokens, into the pool or
 *     Pact's vault, right before the swap call) and pay nothing else but the Qwoop fee and its shares;
 *     or, for a Terminal trade split across the token's Tinyman v2 pool and its Pact pool (routing v2,
 *     Intent.split, which lib/txGuard.ts priced from the chain), exactly two swaps, one on each, each
 *     with its own input right before it and a minimum out no lower than its own floor, the inputs
 *     adding up to what was typed (with the one Qwoop fee on a buy);
 *   - opt in to a token only where the action brings one (a pool buy, a token claim), and only to it;
 *   - carry no note the user did not write: the thesis typed (or the API's fixed swap note) on the main
 *     call, the fee and share notes on their payments, nothing anywhere else. The indexer shows notes
 *     as theses and calls, so a forged one would speak in the user's name.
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
/** The network's minimum fee per transaction (algod's minFee, which the API's fees are counted in). */
export const MIN_TXN_FEE = 1_000n
/**
 * Inner transactions each action may need, in minimum fees (asset creation, payments out, op-up calls
 * paid from the group's fee credit), with room to spare: the factories' op-up budgets are a few hundred
 * each (SETTLE/QUOTE/OVERSHOOT/SELL/VEST/CLAIM_BUDGET), so one call needs at most 3 or 4 op-ups; a
 * rebate claim pays out once and verifies a proof (300 + 70 per node of budget).
 */
const INNER_ROOM: Readonly<Record<Intent['kind'], bigint>> = {
  deposit: 4n,
  curveBuy: 8n,
  curveSell: 8n,
  claimWindow: 6n,
  claimTokens: 6n,
  claimCreatorFees: 4n,
  launch: 8n,
  claimRewards: 5n, // per claim
  poolBuy: 4n,
  poolSell: 4n,
}
/** The inner transactions a split trade's second swap adds, in minimum fees. */
const SPLIT_INNER_ROOM = 2n
/**
 * The most a user pays in fees for this action. The API asks one minimum fee per transaction in the
 * group, inner ones included, plus one, plus 2 per transaction a Falcon account signs
 * (apps/api/src/routes/tx.ts feeFor): 3 per signed transaction covers its own fee and the Falcon
 * extra, INNER_ROOM the inner ones. A compromised API could otherwise burn up to MAX_USER_FEE on
 * every trade; the fee goes to the network, never to it, so this only bounds a nuisance.
 */
export function maxUserFee(intent: Intent, signed: number, appCalls: number): bigint {
  // a split trade's second swap brings its own inner transactions (Tinyman pays out in one, Pact in two)
  const split = (intent.kind === 'poolBuy' || intent.kind === 'poolSell') && intent.split !== undefined ? SPLIT_INNER_ROOM : 0n
  const inner = (intent.kind === 'claimRewards' ? INNER_ROOM.claimRewards * BigInt(Math.max(1, appCalls)) : INNER_ROOM[intent.kind]) + split
  return feeCapFor(signed, inner)
}

/**
 * The most a user pays in fees for a group of `signed` transactions whose calls need at most `inner`
 * inner transactions: the API's fee (one minimum fee per transaction, inner ones included, plus one,
 * plus 2 per transaction a Falcon account signs) with nothing to spare, never above MAX_USER_FEE.
 */
export function feeCapFor(signed: number, inner: bigint): bigint {
  const cap = MIN_TXN_FEE * (3n * BigInt(signed) + 1n + inner)
  return cap < MAX_USER_FEE ? cap : MAX_USER_FEE
}

/**
 * For groups whose API builder writes no note at all (limit orders, the locker): any note is refused,
 * on every transaction, the sponsor's carrier included. A note on the user's transaction would speak
 * in their name on chain.
 */
export function checkNoNotes(txns: readonly algosdk.Transaction[]): void {
  if (txns.some((t) => t.note !== undefined && t.note.length > 0)) throw new GroupRefused('A transaction in this group carries a note, which this action never writes and which would show in your name. Nothing was sent.')
}

/** Refuses a group whose signed transactions pay more in fees than feeCapFor(signed, inner). */
export function checkFeeCap(txns: readonly algosdk.Transaction[], signIndexes: readonly number[], inner: bigint): void {
  const fees = signIndexes.reduce((s, i) => s + (txns[i]?.fee ?? 0n), 0n)
  if (fees > feeCapFor(signIndexes.length, inner)) throw new GroupRefused(`The network fee in this group is ${Number(fees) / 1e6} ALGO, more than this action costs. Nothing was sent.`)
}
/**
 * The most rounds a group may stay valid (lastValid - firstValid). The API builds every group with a
 * 20-round window (apps/api/src/routes/tx.ts VALIDITY_ROUNDS, ~1 minute): raise both together, this one
 * first, or every trade is refused while one side runs the old value.
 */
export const MAX_VALIDITY_ROUNDS = 20n
/** How far a group's first valid round may be ahead of the round the browser read: the API's node can be a little ahead of the public one. */
export const MAX_FIRST_VALID_AHEAD = 5n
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

/**
 * What the user asked for, from the button they pressed (never from the API's answer). `note`: the
 * exact note of the main call (the factory call, or the swap call of a pool trade), absent for none:
 * the thesis the user typed, as the API writes it (thesisNote), or the API's fixed swap note.
 */
export type Intent =
  | { kind: 'deposit'; factory: bigint; launchId: bigint; amount: bigint; note?: Uint8Array }
  | { kind: 'curveBuy'; factory: bigint; launchId: bigint; algoIn: bigint; minOutFloor: bigint; note?: Uint8Array }
  | { kind: 'curveSell'; factory: bigint; launchId: bigint; tokensIn: bigint; minOutFloor: bigint; note?: Uint8Array }
  | { kind: 'claimWindow' | 'claimTokens' | 'claimCreatorFees'; factory: bigint; launchId: bigint }
  /**
   * creatorBuy: the first buy the creator typed, gross microAlgo (0: none), bought in the launch call before the Window.
   * name, unitName, url, metadataHash: what the form sent, as the API reads it (name and ticker trimmed); the
   * ASA keeps them for good (it has no manager), so they must be exactly these. note: the About as the
   * shared thesis note (absent when there is none).
   */
  | { kind: 'launch'; creatorBuy: bigint; name: string; unitName: string; url: string; metadataHash: Uint8Array; note?: Uint8Array }
  | { kind: 'claimRewards' }
  /** `split`: a Terminal trade in two legs (routing v2), each leg's input as the group has it and its own floor, both priced here from the chain. */
  | { kind: 'poolBuy'; algoIn: bigint; minOutFloor: bigint; note?: Uint8Array; split?: SplitLegs }
  /**
   * `outEstimate`: the gross ALGO the swap pays, as the browser priced it from the chain (the API takes
   * the 1% Terminal fee on its own simulation of that output); `slippageBps`: the user's slippage, for
   * LocalNet, where there is no public node to price it. Without both the fee is capped on the minimum out.
   */
  | { kind: 'poolSell'; tokensIn: bigint; minOutFloor: bigint; note?: Uint8Array; outEstimate?: bigint; slippageBps?: number; split?: SplitLegs }

/** One leg of a split Terminal trade: what goes into its pool (ALGO on a buy, tokens on a sell) and the least its swap may ask back. */
export interface SplitLeg {
  amountIn: bigint
  minOutFloor: bigint
}
/** A Terminal trade split across the token's Tinyman v2 pool and its Pact pool (the one GuardOpts.pactPool names). */
export interface SplitLegs {
  tinyman: SplitLeg
  pact: SplitLeg
}

export interface GuardOpts {
  intent?: Intent
  /**
   * The current round, read by the browser from a public node (lib/chain.ts readRound). Without it
   * (LocalNet has no public node) only the window's width and the lease are checked.
   */
  round?: bigint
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
  // a slippage that is not a number keeps none (the strictest floor), never throws
  const slip = Number.isFinite(slippageBps) ? Math.max(0, Math.min(9_000, Math.round(slippageBps))) : 0
  const keep = 10_000n - BigInt(slip) - 300n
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
  checkValidity(txns, opts.round)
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
    // a split trade has two swaps: the minimum out of the trade is the sum of both
    const addMin = (v: bigint | null) => {
      if (v !== null) swapMinOut = (swapMinOut ?? 0n) + v
    }
    if (t.type === algosdk.TransactionType.appl && call && pactPool !== undefined && call.appIndex === pactPool && isPactSwap(call.appArgs)) addMin(argU64(call.appArgs[1]))
    if (t.type === algosdk.TransactionType.appl && call && apps.tinyman !== null && call.appIndex === apps.tinyman) {
      for (const acct of call.accounts) {
        allowed.add(acct.toString())
        pools.add(acct.toString())
      }
      const a = call.appArgs
      if (a.length === 3 && new TextDecoder().decode(a[0]) === 'swap' && a[2]!.length === 8) addMin(algosdk.bytesToBigInt(a[2]!))
    }
  }
  // the Terminal fee: its cap is read from the swap in the same group, never from the API's quote
  const feeTo = feeReceivers(apps)
  let feeCap = 0n
  if (feeTo.size > 0 && swapMinOut !== null) {
    const toPool = txns.filter((t) => t.type === algosdk.TransactionType.pay && t.sender.toString() === me && pools.has(t.payment!.receiver.toString())).reduce((s, t) => s + t.payment!.amount, 0n)
    const sell = txns.some((t) => t.type === algosdk.TransactionType.axfer && t.sender.toString() === me && pools.has(t.assetTransfer!.receiver.toString()))
    // a buy: at most 1% of all the ALGO the trade takes (pool + fee), i.e. fee <= toPool * 1% / 99%;
    // a sell: at most 1% of the ALGO the swap pays out (sellFeeBase)
    feeCap = toPool > 0n ? (toPool * MAX_TERMINAL_FEE_BPS) / (10_000n - MAX_TERMINAL_FEE_BPS) : sell ? (sellFeeBase(swapMinOut, opts.intent) * MAX_TERMINAL_FEE_BPS) / 10_000n : 0n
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

/**
 * How far over the browser's own estimate of a sell's output (from the chain, read after the API
 * simulated it) the API's output may be, in bps: the price may move a little between the two reads.
 */
export const SELL_FEE_SLACK_BPS = 50n

/**
 * The ALGO a pool sell's Terminal fee may be taken on. The API takes it on the output its simulation
 * gave (apps/api/src/routes/tx.ts sellFeeBase), not on the minimum out, so a wide slippage does not
 * shrink it; the guard bounds that output by its own estimate from the chain (plus SELL_FEE_SLACK_BPS),
 * or, on LocalNet, by the output the minimum out and the user's slippage imply. Never less than the
 * minimum out, which the swap pays for sure. Without either, the minimum out alone.
 */
function sellFeeBase(minOut: bigint, intent: Intent | undefined): bigint {
  if (intent?.kind !== 'poolSell') return minOut
  let base = minOut
  if (intent.outEstimate !== undefined) base = (intent.outEstimate * (10_000n + SELL_FEE_SLACK_BPS)) / 10_000n
  else if (intent.slippageBps !== undefined && Number.isInteger(intent.slippageBps) && intent.slippageBps >= 0 && intent.slippageBps <= 5_000) {
    // the API's minOut is out * (10000 - slippage) / 10000, rounded down: the largest out that gives it
    base = ((minOut + 1n) * 10_000n - 1n) / (10_000n - BigInt(intent.slippageBps))
  }
  return base > minOut ? base : minOut
}

/** Group id, network, unsigned transactions and the total fee: rules for any group, whatever it does. */
export function checkWhole(txns: algosdk.Transaction[], signIndexes: number[], me: string, genesisHash: string | undefined): void {
  if (txns.length === 0) throw new GroupRefused('The group is empty. Nothing was sent.')
  // each transaction to sign named once, and in the group: a repeated index would count one transaction
  // several times (the per-action fee cap grows with the number of signed transactions)
  if (signIndexes.length === 0 || new Set(signIndexes).size !== signIndexes.length || signIndexes.some((i) => !Number.isInteger(i) || i < 0 || i >= txns.length)) {
    throw new GroupRefused('The wallet was asked to sign the same transaction twice, or one that is not in the group. Nothing was sent.')
  }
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

/**
 * Every transaction is valid only now: a window of at most MAX_VALIDITY_ROUNDS rounds, that starts at
 * most MAX_FIRST_VALID_AHEAD rounds after `round` (the browser's own read of the chain) and is not
 * over at `round`; and no lease. So whoever holds the signatures (the API sends them) can land the
 * group only within ~25 rounds (~70 s) of this check, never hold it back for a better price. A lease
 * would let the same group block other transactions of the account until its last round; the API sets none.
 * Without `round` (LocalNet) only the width and the lease are checked.
 */
export function checkValidity(txns: algosdk.Transaction[], round: bigint | undefined): void {
  for (const t of txns) {
    if (t.lease !== undefined && t.lease.some((b) => b !== 0)) throw new GroupRefused('A transaction in this group carries a lease, which Qwoop never uses. Nothing was sent.')
    if (t.lastValid <= t.firstValid || t.lastValid - t.firstValid > MAX_VALIDITY_ROUNDS) throw new GroupRefused('A transaction in this group stays valid for longer than a trade needs, so it could be sent much later. Nothing was sent.')
    if (round === undefined) continue
    if (t.firstValid > round + MAX_FIRST_VALID_AHEAD) throw new GroupRefused('A transaction in this group only becomes valid later, so it could be sent at another price. Nothing was sent.')
    if (t.lastValid < round) throw new GroupRefused('This group has already expired. Nothing was sent; try again.')
  }
}

const FEE_NOTE = new TextEncoder().encode('qwoop/terminal-fee')
const NO_NOTE = new Uint8Array()
/** The exact number of app arguments of each factory method a user signs (the selector, then one per non-transaction argument). */
const FACTORY_ARGS = { launch: 6, deposit: 2, claimWindow: 3, buy: 3, sell: 4, claimTokens: 3, claimCreatorFees: 2, rewardsClaim: 4 } as const

/**
 * The group does what the user asked: the right method, launch, amount and minimum output, the one
 * input of a swap, opt-ins only where a token comes in, only the notes the user wrote, and a fee
 * that fits the action.
 */
function checkIntent(txns: algosdk.Transaction[], signIndexes: number[], me: string, apps: KnownApps, intent: Intent, assetId: bigint | undefined, pactPool?: bigint): void {
  const main = intentShape(txns, signIndexes, me, apps, intent, assetId, pactPool)
  checkNotes(txns, signIndexes, apps, intent, main)
  const calls = signIndexes.filter((i) => txns[i]!.type === algosdk.TransactionType.appl).length
  const fees = signIndexes.reduce((s, i) => s + txns[i]!.fee, 0n)
  if (fees > maxUserFee(intent, signIndexes.length, calls)) throw new GroupRefused(`The network fee in this group is ${Number(fees) / 1e6} ALGO, more than this action costs. Nothing was sent.`)
}

/**
 * Only the notes the user wrote: on the main call exactly the intent's note (the thesis typed, the
 * API's fixed swap note, or none); on a pool trade's Qwoop fee its fixed note, on a referral or call
 * author's share its own; nothing on any other transaction, the sponsor's carrier included.
 */
function checkNotes(txns: algosdk.Transaction[], signIndexes: number[], apps: KnownApps, intent: Intent, main: number | readonly number[] | null): void {
  const mains = new Set(main === null ? [] : typeof main === 'number' ? [main] : main)
  const signing = new Set(signIndexes)
  const pool = intent.kind === 'poolBuy' || intent.kind === 'poolSell'
  const feeTo = feeReceivers(apps)
  const want = ('note' in intent ? intent.note : undefined) ?? NO_NOTE
  txns.forEach((t, i) => {
    const n = t.note ?? NO_NOTE
    if (mains.has(i)) {
      if (!eq(n, want)) throw new GroupRefused('This group carries a different note than the one you wrote (your thesis, or none), which would show in your name. Nothing was sent.')
      return
    }
    if (n.length === 0) return
    const pay = t.type === algosdk.TransactionType.pay && signing.has(i)
    if (pool && pay && (refLevelOf(n) !== null || isCallNote(n))) return
    if (pool && pay && feeTo.has(t.payment!.receiver.toString()) && eq(n, FEE_NOTE)) return
    throw new GroupRefused('A transaction in this group carries a note you did not write, which would show in your name. Nothing was sent.')
  })
}

/** An opt-in of the account to `asset`: 0 of it, from and to the account. */
const isOptIn = (t: algosdk.Transaction, me: string, asset: bigint) =>
  t.type === algosdk.TransactionType.axfer && t.assetTransfer!.amount === 0n && t.assetTransfer!.receiver.toString() === me && t.sender.toString() === me && t.assetTransfer!.assetIndex === asset

/** The intent's checks on methods, amounts and transfers; returns the index of the main call, both swaps of a split trade (null: a rebate claim, which has several). */
function intentShape(txns: algosdk.Transaction[], signIndexes: number[], me: string, apps: KnownApps, intent: Intent, assetId: bigint | undefined, pactPool?: bigint): number | readonly number[] | null {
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
  const axfers = mine.filter(({ t }) => t.type === algosdk.TransactionType.axfer)
  // a payment of the Qwoop fee, or of a referral or call author's share of it (checkGroup caps them)
  const feePay = (t: algosdk.Transaction) => t.type === algosdk.TransactionType.pay && (feeTo.has(t.payment!.receiver.toString()) || refLevelOf(t.note) !== null || isCallNote(t.note))

  const pool = intent.kind === 'poolBuy' || intent.kind === 'poolSell'
  if (pool && intent.split !== undefined) return splitShape({ txns, mine, me, apps, intent: intent as SplitIntent, assetId, tinymanCalls, pactCalls, calls: calls.length, ownCalls: ownCalls.length, algoOut, sends, axfers, feePay })
  if (pool) {
    if (tinymanCalls.length + pactCalls.length !== 1 || calls.length !== 1 || ownCalls.length !== 0) throw new GroupRefused('This trade should be exactly one swap, on Tinyman or Pact. Nothing was sent.')
    if (assetId === undefined) throw new GroupRefused('The site does not know which token this trade is for. Nothing was sent.')
    const swapTxn = tinymanCalls[0] ?? pactCalls[0]!
    let minOut: bigint | null
    let venue: string
    if (tinymanCalls.length === 1) {
      const a = swapTxn.applicationCall!.appArgs
      minOut = argU64(a[2])
      if (a.length !== 3 || new TextDecoder().decode(a[0]) !== 'swap' || new TextDecoder().decode(a[1]) !== 'fixed-input' || minOut === null) throw new GroupRefused('The Tinyman call in this group is not a plain swap. Nothing was sent.')
      venue = tinymanPool(apps.tinyman!, assetId)
    } else {
      const a = swapTxn.applicationCall!.appArgs
      minOut = argU64(a[1])
      if (!isPactSwap(a) || a.length !== 2 || minOut === null) throw new GroupRefused('The Pact call in this group is not a plain swap. Nothing was sent.')
      venue = apps.pact!.vaultAddress
    }
    if (minOut < intent.minOutFloor) throw new GroupRefused('The minimum you would get back is far below the price on chain right now. Nothing was sent; check the quote and try again.')
    // the swap's one input: the user's transaction right before the swap call, into the pool (or Pact's vault)
    const at = txns.indexOf(swapTxn)
    const input = mine.find(({ i }) => i === at - 1)?.t
    if (intent.kind === 'poolBuy') {
      if (input === undefined || input.type !== algosdk.TransactionType.pay || input.payment!.receiver.toString() !== venue) throw new GroupRefused('The ALGO of this buy does not go into the pool right before the swap. Nothing was sent.')
      // every other payment is the Qwoop fee or one of its shares: no second payment into the pool or to any contract
      if (mine.some(({ t }) => t.type === algosdk.TransactionType.pay && t !== input && !feePay(t))) throw new GroupRefused('This buy pays something other than the pool and the Qwoop fee. Nothing was sent.')
      if (algoOut !== intent.algoIn) throw new GroupRefused(`This trade would take ${Number(algoOut) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed. Nothing was sent.`)
      if (sends.length !== 0) throw new GroupRefused('A buy does not send tokens. Nothing was sent.')
      // at most one opt-in, to the token bought
      if (axfers.length > 1 || axfers.some(({ t }) => !isOptIn(t, me, assetId))) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
    } else {
      if (sends.length !== 1 || sends[0]!.t.assetTransfer!.amount !== intent.tokensIn || sends[0]!.t.assetTransfer!.assetIndex !== assetId) throw new GroupRefused('This trade would send a different amount of tokens than you typed. Nothing was sent.')
      if (input === undefined || input !== sends[0]!.t || input.assetTransfer!.receiver.toString() !== venue) throw new GroupRefused('The tokens of this sell do not go into the pool right before the swap. Nothing was sent.')
      // a sell brings ALGO, not a token: no opt-in either
      if (axfers.length !== 1) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
      if (mine.some(({ t }) => t.type === algosdk.TransactionType.pay && !feePay(t))) throw new GroupRefused('A sell pays only the Qwoop fee. Nothing was sent.')
    }
    return at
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
    if (axfers.length !== 0) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
    for (const { t } of ownCalls) {
      const c = t.applicationCall!
      if (!rewardsApps.includes(c.appIndex) || !eq(c.appArgs[0], SELECTOR.rewardsClaim) || c.appArgs.length !== FACTORY_ARGS.rewardsClaim) throw ALGOD_REFUSE('This is not the rebate claim you asked for.')
      if (argAddr(c.appArgs[1]) !== me) throw ALGOD_REFUSE('This claim pays another account.')
    }
    return null
  }
  if (ownCalls.length !== 1 || calls.length !== 1) throw new GroupRefused('This group should hold exactly one call to a Qwoop contract. Nothing was sent.')
  const call = ownCalls[0]!
  const c = call.t.applicationCall!
  const a = c.appArgs
  const onFactory = (want: { factory: bigint; launchId: bigint }) => {
    if (c.appIndex !== want.factory) throw new GroupRefused('This call goes to another Qwoop factory than the launch you are on. Nothing was sent.')
    if (argU64(a[1]) !== want.launchId) throw new GroupRefused('This call is for another launch than the one on screen. Nothing was sent.')
  }
  // the method's selector and exactly its number of arguments
  const method = (m: keyof typeof FACTORY_ARGS, what: string) => {
    if (!eq(a[0], SELECTOR[m]) || a.length !== FACTORY_ARGS[m]) throw ALGOD_REFUSE(what)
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
  // only a token claim brings a token into the wallet, so only it may opt in, once, to exactly that token.
  // Anywhere else an opt-in would lock ALGO in a minimum balance and put an unknown token in the wallet
  if (intent.kind === 'claimTokens') {
    if (assetId === undefined) throw new GroupRefused('The site does not know which token this claim is for. Nothing was sent.')
    if (axfers.length > 1 || axfers.some(({ t }) => !isOptIn(t, me, assetId))) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
  } else if (axfers.length !== 0) {
    throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
  }
  switch (intent.kind) {
    case 'deposit': {
      method('deposit', 'This is not the Window deposit you asked for.')
      onFactory(intent)
      const amt = payArg()
      if (amt < intent.amount || amt > intent.amount + MAX_BOX_MBR) throw ALGOD_REFUSE(`This deposit would take ${Number(amt) / 1e6} ALGO, not the ${Number(intent.amount) / 1e6} you typed.`)
      break
    }
    case 'curveBuy': {
      method('buy', 'This is not the buy you asked for.')
      onFactory(intent)
      const amt = payArg()
      if (amt < intent.algoIn || amt > intent.algoIn + MAX_BOX_MBR) throw ALGOD_REFUSE(`This buy would take ${Number(amt) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed.`)
      const minOut = argU64(a[2])
      if (minOut === null || minOut < intent.minOutFloor) throw ALGOD_REFUSE('The minimum you would get back is far below the price on chain right now. Check the quote and try again.')
      break
    }
    case 'curveSell': {
      method('sell', 'This is not the sell you asked for.')
      onFactory(intent)
      noPay()
      if (argU64(a[2]) !== intent.tokensIn) throw ALGOD_REFUSE('This sell is for a different amount of tokens than you typed.')
      const minOut = argU64(a[3])
      if (minOut === null || minOut < intent.minOutFloor) throw ALGOD_REFUSE('The minimum you would get back is far below the price on chain right now. Check the quote and try again.')
      break
    }
    case 'claimWindow':
    case 'claimTokens': {
      method(intent.kind, 'This is not the claim you asked for.')
      onFactory(intent)
      noPay()
      if (argAddr(a[2]) !== me) throw ALGOD_REFUSE('This claim is for another account.')
      break
    }
    case 'claimCreatorFees': {
      method('claimCreatorFees', 'This is not the claim you asked for.')
      onFactory(intent)
      noPay()
      break
    }
    case 'launch': {
      if (!isFactory(c.appIndex)) throw ALGOD_REFUSE('This is not the launch you asked for.')
      method('launch', 'This is not the launch you asked for.')
      // new launches go on the newest factory (the list is oldest first): an older one may be the version a fix replaced
      if (c.appIndex !== apps.factories.at(-1)) throw ALGOD_REFUSE('This launch goes to an older Qwoop factory, not the current one.')
      if (argU64(a[5]) !== intent.creatorBuy) throw ALGOD_REFUSE('This launch has a different first buy than you typed.')
      // byte for byte the ABI strings the API encodes: the ASA keeps them for good
      if (!eq(a[1], ABI_STRING.encode(intent.name))) throw ALGOD_REFUSE('This launch has a different name than you typed.')
      if (!eq(a[2], ABI_STRING.encode(intent.unitName))) throw ALGOD_REFUSE('This launch has a different ticker than you typed.')
      if (!eq(a[3], ABI_STRING.encode(intent.url))) throw ALGOD_REFUSE('This launch has a different image link than you typed.')
      if (!eq(a[4], intent.metadataHash)) throw ALGOD_REFUSE('This launch has a different image hash than the image you picked.')
      if (!eq(call.t.note ?? NO_NOTE, intent.note ?? NO_NOTE)) throw ALGOD_REFUSE('This launch carries a different note than your About.')
      const amt = payArg()
      if (amt > intent.creatorBuy + MAX_LAUNCH_OVER_BUY) throw ALGOD_REFUSE(`This launch would cost ${Number(amt) / 1e6} ALGO, more than the fee and your first buy.`)
      break
    }
  }
  return call.i
}

type SplitIntent = Extract<Intent, { kind: 'poolBuy' | 'poolSell' }> & { split: SplitLegs }

/**
 * A Terminal trade split across the token's Tinyman v2 pool and its Pact pool (routing v2): exactly two
 * swaps, one Tinyman fixed-input swap on the token's own pool and one swap on the Pact pool
 * lib/txGuard.ts checked, nothing else called; each leg's input is the user's transaction right
 * before its swap, into that leg's pool (or Pact's vault), of exactly the amount the leg was priced
 * for, and each swap's minimum out is at least that leg's floor. A buy pays nothing else but the
 * Qwoop fee and its shares, and all its ALGO adds up to what was typed; a sell sends exactly the
 * tokens typed, split between the two pools, and pays only the Qwoop fee. Returns both swaps' indexes.
 */
function splitShape(o: {
  txns: algosdk.Transaction[]
  mine: { i: number; t: algosdk.Transaction }[]
  me: string
  apps: KnownApps
  intent: SplitIntent
  assetId: bigint | undefined
  tinymanCalls: algosdk.Transaction[]
  pactCalls: algosdk.Transaction[]
  calls: number
  ownCalls: number
  algoOut: bigint
  sends: { i: number; t: algosdk.Transaction }[]
  axfers: { i: number; t: algosdk.Transaction }[]
  feePay: (t: algosdk.Transaction) => boolean
}): number[] {
  const { txns, mine, me, apps, intent, assetId } = o
  if (o.tinymanCalls.length !== 1 || o.pactCalls.length !== 1 || o.calls !== 2 || o.ownCalls !== 0 || apps.tinyman === null || apps.pact == null) {
    throw new GroupRefused("This trade should be one swap on Tinyman and one on Pact, on the token's own pools. Nothing was sent.")
  }
  if (assetId === undefined) throw new GroupRefused('The site does not know which token this trade is for. Nothing was sent.')
  const tCall = o.tinymanCalls[0]!
  const pCall = o.pactCalls[0]!
  const ta = tCall.applicationCall!.appArgs
  const tMin = argU64(ta[2])
  if (ta.length !== 3 || new TextDecoder().decode(ta[0]) !== 'swap' || new TextDecoder().decode(ta[1]) !== 'fixed-input' || tMin === null) throw new GroupRefused('The Tinyman call in this group is not a plain swap. Nothing was sent.')
  const pa = pCall.applicationCall!.appArgs
  const pMin = argU64(pa[1])
  if (!isPactSwap(pa) || pa.length !== 2 || pMin === null) throw new GroupRefused('The Pact call in this group is not a plain swap. Nothing was sent.')
  if (tMin < intent.split.tinyman.minOutFloor || pMin < intent.split.pact.minOutFloor) throw new GroupRefused('The minimum you would get back is far below the price on chain right now. Nothing was sent; check the quote and try again.')
  const legs = [
    { call: tCall, venue: tinymanPool(apps.tinyman, assetId), amount: intent.split.tinyman.amountIn },
    { call: pCall, venue: apps.pact.vaultAddress, amount: intent.split.pact.amountIn },
  ]
  const inputs: algosdk.Transaction[] = []
  for (const leg of legs) {
    // each leg's one input: the user's transaction right before its swap, into its own pool, of the amount priced
    const at = txns.indexOf(leg.call)
    const input = mine.find(({ i }) => i === at - 1)?.t
    if (input === undefined) throw new GroupRefused('The input of a swap in this trade is not right before it. Nothing was sent.')
    if (intent.kind === 'poolBuy') {
      if (input.type !== algosdk.TransactionType.pay || input.payment!.receiver.toString() !== leg.venue) throw new GroupRefused('The ALGO of this buy does not go into each pool right before its swap. Nothing was sent.')
      if (input.payment!.amount !== leg.amount) throw new GroupRefused('A leg of this trade puts a different amount into its pool than was priced. Nothing was sent.')
    } else {
      if (input.type !== algosdk.TransactionType.axfer || input.assetTransfer!.receiver.toString() !== leg.venue || input.assetTransfer!.assetIndex !== assetId) throw new GroupRefused('The tokens of this sell do not go into each pool right before its swap. Nothing was sent.')
      if (input.assetTransfer!.amount !== leg.amount) throw new GroupRefused('A leg of this trade puts a different amount into its pool than was priced. Nothing was sent.')
    }
    inputs.push(input)
  }
  if (intent.kind === 'poolBuy') {
    // every other payment is the Qwoop fee or one of its shares, and all of it is what was typed
    if (mine.some(({ t }) => t.type === algosdk.TransactionType.pay && !inputs.includes(t) && !o.feePay(t))) throw new GroupRefused('This buy pays something other than the pools and the Qwoop fee. Nothing was sent.')
    if (o.algoOut !== intent.algoIn) throw new GroupRefused(`This trade would take ${Number(o.algoOut) / 1e6} ALGO, not the ${Number(intent.algoIn) / 1e6} you typed. Nothing was sent.`)
    if (o.sends.length !== 0) throw new GroupRefused('A buy does not send tokens. Nothing was sent.')
    if (o.axfers.length > 1 || o.axfers.some(({ t }) => !isOptIn(t, me, assetId))) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
  } else {
    const sent = o.sends.reduce((s, { t }) => s + t.assetTransfer!.amount, 0n)
    if (o.sends.length !== 2 || o.sends.some(({ t }) => !inputs.includes(t)) || sent !== intent.tokensIn) throw new GroupRefused('This trade would send a different amount of tokens than you typed. Nothing was sent.')
    if (o.axfers.length !== 2) throw new GroupRefused('This group would add a token to your wallet that this action does not need. Nothing was sent.')
    if (mine.some(({ t }) => t.type === algosdk.TransactionType.pay && !o.feePay(t))) throw new GroupRefused('A sell pays only the Qwoop fee. Nothing was sent.')
  }
  return [txns.indexOf(tCall), txns.indexOf(pCall)]
}
