import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import lockerSpec from '../../../contracts/smart_contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import { GroupRefused } from '../lib/guard'
import { addPreset, fromBase, holdingAmount, humanLocker, toBase } from '../lib/locker'
import { LOCKER_SELECTOR, type LockerGuardOpts, type LockerIntent, MAX_LOCK_BOX_PAY, checkLockerGroup, lockerIntent } from '../lib/lockerGuard'

/**
 * The browser's check of QwoopLocker groups: the shapes the API builds (apps/api/src/locker.ts) go
 * through, and every way a compromised API could bend them is refused before the wallet opens.
 */
const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const params = (fee = 0n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const LOCKER = 4242n
const OTHER_APP = 4343n
const lockerAddr = algosdk.getApplicationAddress(LOCKER).toString()
const ASSET = 77n
const UNLOCK = 1_900_000_000n
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)

const pay = (receiver: string, amount: bigint, extra: Partial<{ sender: string; closeRemainderTo: string; rekeyTo: string; fee: bigint }> = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: extra.sender ?? me, receiver, amount, suggestedParams: params(extra.fee), ...(extra.closeRemainderTo ? { closeRemainderTo: extra.closeRemainderTo } : {}), ...(extra.rekeyTo ? { rekeyTo: extra.rekeyTo } : {}) })
const axfer = (receiver: string, amount: bigint, extra: Partial<{ assetIndex: bigint; closeRemainderTo: string; assetSender: string }> = {}) =>
  algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver, amount, assetIndex: extra.assetIndex ?? ASSET, suggestedParams: params(), ...(extra.closeRemainderTo ? { closeRemainderTo: extra.closeRemainderTo } : {}), ...(extra.assetSender ? { assetSender: extra.assetSender } : {}) })
const call = (appArgs: Uint8Array[], extra: Partial<{ appIndex: bigint; onComplete: algosdk.OnApplicationComplete }> = {}) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: extra.appIndex ?? LOCKER, onComplete: extra.onComplete ?? algosdk.OnApplicationComplete.NoOpOC, appArgs, suggestedParams: params(), foreignAssets: [ASSET] })
const carrier = () => pay(sponsor, 0n, { sender: sponsor, fee: 5_000n })

const optInPay = () => pay(lockerAddr, 109_300n)
const optInCall = (asset = ASSET) => call([LOCKER_SELECTOR.optIn, u64(asset)])
const lockAxfer = (amount = 5_000_000n, assetIndex = ASSET) => axfer(lockerAddr, amount, { assetIndex })
const boxPay = (amount = 31_700n) => pay(lockerAddr, amount)
const lockCall = (unlockAt = UNLOCK) => call([LOCKER_SELECTOR.lock, u64(unlockAt)])

const lockIntent: LockerIntent = { kind: 'lock', asset: ASSET, amount: 5_000_000n, unlockAt: UNLOCK, decimals: 6 }

/** Groups the transactions (a sponsor carrier last unless told not to) and runs the guard; null when it lets them through. */
type LockOnChain = LockerGuardOpts['lockOnChain']
/** Lock 3's box as the chain holds it, in the tests below: this account's, 5 tokens of ASSET. */
const BOX_3 = { owner: me, asset: ASSET, amount: 5_000_000n }

function run(
  txns: algosdk.Transaction[],
  intent: LockerIntent,
  sign?: number[],
  o: { carrier?: boolean; locker?: bigint | null; group?: boolean; assetDecimals?: number | null | 'none'; lockOnChain?: LockOnChain | 'none'; round?: bigint } = {},
) {
  const all = o.carrier === false ? txns : [...txns, carrier()]
  if (o.group !== false) algosdk.assignGroupID(all)
  const signIndexes = sign ?? txns.map((_, i) => i)
  // the token's decimals as the chain has them: 6 unless a test says otherwise
  const assetDecimals = o.assetDecimals === 'none' ? undefined : o.assetDecimals === undefined ? 6 : o.assetDecimals
  // the extended lock's box as the chain has it: lock 3 unless a test says otherwise
  const lockOnChain = o.lockOnChain === 'none' ? undefined : o.lockOnChain === undefined ? BOX_3 : o.lockOnChain
  try {
    checkLockerGroup(all.map((t) => algosdk.encodeUnsignedTransaction(t)), signIndexes, me, intent, {
      locker: o.locker === undefined ? LOCKER : o.locker,
      genesisHash: GH_B64,
      ...(assetDecimals !== undefined ? { assetDecimals } : {}),
      ...(lockOnChain !== undefined ? { lockOnChain } : {}),
      ...(o.round !== undefined ? { round: o.round } : {}),
    })
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

describe('the locker selectors', () => {
  it('are the ARC-56 spec methods, with the same arguments', () => {
    const spec = Object.fromEntries((lockerSpec.methods as { name: string; args: { type: string }[]; returns: { type: string } }[]).map((m) => [m.name, `${m.name}(${m.args.map((a) => a.type).join(',')})${m.returns.type}`]))
    for (const [name, selector] of Object.entries(LOCKER_SELECTOR)) {
      expect(algosdk.ABIMethod.fromSignature(spec[name]!).getSelector()).toEqual(selector)
    }
  })
})

describe('a lock', () => {
  it('lets the first lock of a token through (opt-in, tokens, deposit, call), and a later one', () => {
    expect(run([optInPay(), optInCall(), lockAxfer(), boxPay(), lockCall()], lockIntent)).toBeNull()
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent)).toBeNull()
    // without a sponsor the user pays the fee: no carrier
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { carrier: false })).toBeNull()
  })

  it('refuses another token, amount or unlock date than the one shown', () => {
    expect(run([lockAxfer(4_000_000n), boxPay(), lockCall()], lockIntent)).toMatch(/different amount/)
    expect(run([lockAxfer(5_000_000n, 78n), boxPay(), lockCall()], lockIntent)).toMatch(/different token/)
    expect(run([lockAxfer(), boxPay(), lockCall(UNLOCK - 1n)], lockIntent)).toMatch(/different unlock date/)
    expect(run([optInPay(), optInCall(78n), lockAxfer(), boxPay(), lockCall()], lockIntent)).toMatch(/opts the locker in to a different token/)
  })

  it('refuses tokens or ALGO going anywhere but the locker', () => {
    expect(run([axfer(thief, 5_000_000n), boxPay(), lockCall()], lockIntent)).toMatch(/not the Qwoop locker/)
    expect(run([lockAxfer(), pay(thief, 31_700n), lockCall()], lockIntent)).toMatch(/not the Qwoop locker/)
    expect(run([lockAxfer(), boxPay(), lockCall(), pay(lockerAddr, 1_000_000n)], lockIntent)).toMatch(/pays more than a lock takes/)
    expect(run([lockAxfer(), boxPay(), lockAxfer(1n), lockCall()], lockIntent)).toMatch(/tokens of this lock|moves more tokens/)
  })

  it('caps the deposits', () => {
    expect(run([lockAxfer(), boxPay(MAX_LOCK_BOX_PAY + 1n), lockCall()], lockIntent)).toMatch(/far above what a lock takes/)
    expect(run([pay(lockerAddr, 5_000_000n), optInCall(), lockAxfer(), boxPay(), lockCall()], lockIntent)).toMatch(/far above what it takes/)
  })

  it('refuses close-outs, rekeys, clawbacks and other apps', () => {
    expect(run([lockAxfer(), pay(lockerAddr, 31_700n, { closeRemainderTo: thief }), lockCall()], lockIntent)).toMatch(/empty your account/)
    expect(run([lockAxfer(), pay(lockerAddr, 31_700n, { rekeyTo: thief }), lockCall()], lockIntent)).toMatch(/hand control/)
    expect(run([axfer(lockerAddr, 5_000_000n, { closeRemainderTo: thief }), boxPay(), lockCall()], lockIntent)).toMatch(/close out your tokens/)
    expect(run([axfer(lockerAddr, 5_000_000n, { assetSender: thief }), boxPay(), lockCall()], lockIntent)).toMatch(/clawback/)
    expect(run([lockAxfer(), boxPay(), call([LOCKER_SELECTOR.lock, u64(UNLOCK)], { appIndex: OTHER_APP })], lockIntent)).toMatch(/not to the Qwoop locker/)
    expect(run([lockAxfer(), boxPay(), call([LOCKER_SELECTOR.lock, u64(UNLOCK)], { onComplete: algosdk.OnApplicationComplete.OptInOC })], lockIntent)).toMatch(/more than a plain call/)
    expect(run([lockAxfer(), boxPay(), lockCall(), call([LOCKER_SELECTOR.withdraw, u64(0n)])], lockIntent)).toMatch(/exactly one lock/)
  })

  it('refuses a group that is not bound together, or a transaction from someone else', () => {
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { group: false })).toMatch(/not bound together/)
    expect(run([lockAxfer(), boxPay(), lockCall(), pay(thief, 1n, { sender: thief })], lockIntent, [0, 1, 2])).toMatch(/not the fee sponsor/)
  })

  it('refuses decimals that disagree with the chain, or a lock the chain could not check; LocalNet (null) skips it', () => {
    // an API that said 12 decimals for a 6-decimal token would lock 10^6 times what was typed
    expect(run([lockAxfer(), boxPay(), lockCall()], { ...lockIntent, decimals: 12 } as LockerIntent)).toMatch(/worked out with 12 decimals, but the token has 6 on chain/)
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { assetDecimals: 0 })).toMatch(/but the token has 0 on chain/)
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { assetDecimals: 'none' })).toMatch(/could not be read from the chain/)
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { assetDecimals: null })).toBeNull()
  })

  it('refuses everything when the build has no locker id', () => {
    expect(run([lockAxfer(), boxPay(), lockCall()], lockIntent, undefined, { locker: null })).toMatch(/without the locker id/)
  })
})

describe('the validity window', () => {
  // the API builds every locker group valid for 20 rounds from now (routes/tx.ts VALIDITY_ROUNDS)
  const at = (firstValid: bigint, lastValid: bigint) => (ts: algosdk.Transaction[]) => ts.map((t) => Object.assign(t, { firstValid, lastValid }))
  it('lets a group valid only for the next 20 rounds through', () => {
    expect(run(at(1n, 21n)([lockAxfer(), boxPay(), lockCall()]), lockIntent, undefined, { round: 3n })).toBeNull()
  })
  it('refuses a group that stays valid too long, starts later, has expired or carries a lease', () => {
    expect(run(at(1n, 1001n)([lockAxfer(), boxPay(), lockCall()]), lockIntent)).toMatch(/longer than a trade needs/)
    expect(run(at(500n, 520n)([lockAxfer(), boxPay(), lockCall()]), lockIntent, undefined, { round: 3n })).toMatch(/only becomes valid later/)
    expect(run(at(1n, 21n)([lockAxfer(), boxPay(), lockCall()]), lockIntent, undefined, { round: 30n })).toMatch(/already expired/)
    const leased = lockCall()
    Object.assign(leased, { lease: new Uint8Array(32).fill(1) })
    expect(run([lockAxfer(), boxPay(), leased], lockIntent)).toMatch(/lease/)
  })
})

describe('a withdrawal and an extension', () => {
  const w: LockerIntent = { kind: 'withdrawLock', lockId: 3n, asset: ASSET }
  const x: LockerIntent = { kind: 'extendLock', lockId: 3n, unlockAt: UNLOCK + 86_400n, asset: ASSET, amount: 5_000_000n }

  it('let the API shapes through: a withdrawal (with the opt-in back to the token when needed), an extension', () => {
    expect(run([call([LOCKER_SELECTOR.withdraw, u64(3n)])], w)).toBeNull()
    expect(run([axfer(me, 0n), call([LOCKER_SELECTOR.withdraw, u64(3n)])], w)).toBeNull()
    expect(run([call([LOCKER_SELECTOR.extend, u64(3n), u64(UNLOCK + 86_400n)])], x)).toBeNull()
  })

  it('refuse another lock, another date, a payment or tokens leaving the wallet', () => {
    expect(run([call([LOCKER_SELECTOR.withdraw, u64(4n)])], w)).toMatch(/another lock/)
    expect(run([axfer(me, 0n, { assetIndex: 78n }), call([LOCKER_SELECTOR.withdraw, u64(3n)])], w)).toMatch(/does not send tokens/)
    expect(run([axfer(lockerAddr, 1n), call([LOCKER_SELECTOR.withdraw, u64(3n)])], w)).toMatch(/does not send tokens/)
    expect(run([pay(lockerAddr, 1n), call([LOCKER_SELECTOR.withdraw, u64(3n)])], w)).toMatch(/should not pay/)
    expect(run([call([LOCKER_SELECTOR.extend, u64(3n), u64(UNLOCK)])], x)).toMatch(/different unlock date/)
    expect(run([call([LOCKER_SELECTOR.extend, u64(4n), u64(UNLOCK + 86_400n)])], x)).toMatch(/another lock/)
    expect(run([call([LOCKER_SELECTOR.withdraw, u64(3n)])], x)).toMatch(/not the extension/)
    expect(run([pay(lockerAddr, 1n), call([LOCKER_SELECTOR.extend, u64(3n), u64(UNLOCK + 86_400n)])], x)).toMatch(/should not pay or move/)
  })

  it('checks an extension against the lock\'s box on chain, not the API\'s lock id alone', () => {
    const ext = () => [call([LOCKER_SELECTOR.extend, u64(3n), u64(UNLOCK + 86_400n)])]
    // the box says what the screen says: through
    expect(run(ext(), x)).toBeNull()
    // an API that put another lock's id behind the button: the box on chain gives it away
    expect(run(ext(), x, undefined, { lockOnChain: { ...BOX_3, owner: thief } })).toMatch(/not yours/)
    expect(run(ext(), x, undefined, { lockOnChain: { ...BOX_3, asset: 78n } })).toMatch(/different token/)
    expect(run(ext(), x, undefined, { lockOnChain: { ...BOX_3, amount: 5_000_001n } })).toMatch(/different amount/)
    expect(run(ext(), x, undefined, { lockOnChain: 'missing' })).toMatch(/does not exist on chain/)
    // the box could not be read: refused; LocalNet (null, no public node) skips the check
    expect(run(ext(), x, undefined, { lockOnChain: 'none' })).toMatch(/could not be read from the chain/)
    expect(run(ext(), x, undefined, { lockOnChain: null })).toBeNull()
  })
})

describe('the request and the helpers', () => {
  it('reads the intent from the button, and refuses what it cannot read', () => {
    expect(lockerIntent('lock', { assetId: '77', amount: '5000000', unlockAt: '1900000000', decimals: 6 })).toEqual(lockIntent)
    expect(() => lockerIntent('lock', { assetId: '77', amount: '5000000', unlockAt: '1900000000' })).toThrow(/decimals/)
    expect(lockerIntent('withdrawLock', { lockId: '3', assetId: '77' })).toEqual({ kind: 'withdrawLock', lockId: 3n, asset: ASSET })
    expect(lockerIntent('extendLock', { lockId: '3', unlockAt: '1900086400', assetId: '77', amount: '5000000' })).toEqual({ kind: 'extendLock', lockId: 3n, unlockAt: UNLOCK + 86_400n, asset: ASSET, amount: 5_000_000n })
    // an extension without the lock's token and amount cannot be checked against the chain
    expect(() => lockerIntent('extendLock', { lockId: '3', unlockAt: '1900086400' })).toThrow(GroupRefused)
    expect(() => lockerIntent('lock', { assetId: '77', amount: '-1', unlockAt: '1' })).toThrow(GroupRefused)
    expect(() => lockerIntent('sell', {})).toThrow(GroupRefused)
  })

  it('counts months on the calendar and amounts in the token\'s decimals', () => {
    const aug31 = Date.UTC(2027, 7, 31, 12) / 1000
    expect(new Date(addPreset(aug31, { label: '6 months', months: 6 }) * 1000).toISOString()).toBe('2028-02-29T12:00:00.000Z')
    expect(addPreset(aug31, { label: '30 days', days: 30 }) - aug31).toBe(30 * 86_400)
    expect(toBase('1.5', 6)).toBe(1_500_000n)
    expect(toBase('1.1234567', 6)).toBe(0n)
    expect(toBase('3', 0)).toBe(3n)
    expect(fromBase(1_500_000n, 6)).toBe('1.5')
    expect(fromBase(2n ** 64n - 1n, 0)).toBe('18446744073709551615')
  })

  it('says the contract messages plainly', () => {
    expect(humanLocker('still locked')).toMatch(/Nobody can withdraw it before the unlock date/)
    expect(humanLocker('only later')).toMatch(/never shortened/)
    expect(humanLocker('logic eval error: assert failed: asset has a clawback address: refused')).toMatch(/does not accept tokens with a clawback address/)
    expect(humanLocker('assert failed: asset is frozen by default: refused')).toMatch(/does not accept tokens that are frozen by default/)
    expect(humanLocker('something else')).toBe('something else')
  })

  it('reads a wallet\'s holding exactly, past 2^53 (JSON numbers would round it)', () => {
    const big = 18_446_744_073_709_551_615n
    expect(holdingAmount(`{"asset-holding":{"amount":${big},"asset-id":77,"is-frozen":false},"round":5}`)).toBe(big)
    expect(holdingAmount('{"asset-holding":{"amount":9007199254740993,"asset-id":77,"is-frozen":false}}')).toBe(9_007_199_254_740_993n)
    expect(holdingAmount('{"round":5,"asset-holding":{"asset-id":77,"is-frozen":false,"amount":12}}')).toBe(12n)
    // a node that leaves zero out, no holding at all, and an answer that is not JSON
    expect(holdingAmount('{"asset-holding":{"asset-id":77,"is-frozen":false}}')).toBe(0n)
    expect(holdingAmount('{"round":5}')).toBeNull()
    expect(holdingAmount('<html>')).toBeUndefined()
  })
})
