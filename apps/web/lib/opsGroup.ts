import algosdk from 'algosdk'

/** The only account this desk signs for: the treasury (a Falcon account in Pera). */
export const TREASURY = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
/** Algorand mainnet's genesis hash. */
export const MAINNET_GENESIS = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
/** A sanity cap on what one group may take out of the treasury, fees included (µALGO). */
export const MAX_OUT = 30_000_000n

/**
 * Treasury liquidity (owner decision, 18 Dec; contracts/deploy/pol-cli.ts): the only two groups
 * here that may move an asset. The POL add puts ALGO and $QWOOP into the Tinyman v2 $QWOOP pool
 * (its own cap, POL_MAX_OUT); the LP lock puts the LP tokens into Locker v2. $QWOOP may go only to
 * that pool, the LP only to the locker (or a 0-amount opt-in to the treasury itself).
 */
export const QWOOP_ASA = 3802719869n
export const POL_LP_ASA = 3802723409n
export const TINYMAN_APP = 1002541853n
/** The Tinyman v2 pool logicsig of ($QWOOP, ALGO) on TINYMAN_APP (checked in the tests). */
export const TINYMAN_QWOOP_POOL = 'DV4OZVL7Z66YF2BOMPOGD5LOC5XI5A7ZIPZZUZWB7KHVOQCJ2K2BFGYY4I'
export const LOCKER_V2_APP = 3816383772n
/** Locker v2's app address (checked in the tests). */
export const LOCKER_V2 = 'FXCLUVDGKEQMTEEHGPAAFEUXYQL2E2SQHYYQNRMKUP4SS4EQJDG5EUMUWM'
/** The cap of a recognised POL add only (µALGO, fees included). */
export const POL_MAX_OUT = 1_050_000_000n

const ASSET_NAMES: Record<string, string> = { [QWOOP_ASA.toString()]: '$QWOOP', [POL_LP_ASA.toString()]: 'LP $QWOOP-ALGO' }
const LABELS: Record<string, string> = { [TINYMAN_QWOOP_POOL]: 'Tinyman pool $QWOOP', [LOCKER_V2]: 'Locker v2', [TREASURY]: 'treasury (itself)' }
const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
const LOCK_SELECTOR = sel('lock(axfer,pay,uint64)uint64')
const OPTIN_SELECTOR = sel('optIn(pay,uint64)void')

export type GroupKind = 'pol-add' | 'pol-lock' | 'other'

export interface GroupFile {
  network: string
  purpose?: string
  txns: string[]
  summary?: string[]
}

export interface Row {
  i: number
  type: string
  sender: string
  to: string
  /** A name for the receiver or the app when the desk knows it ("Tinyman pool $QWOOP", "Locker v2"), else ''. */
  label: string
  /** ALGO paid (µALGO). */
  amount: bigint
  /** The asset an asset transfer moves, and how much (base units); null otherwise. */
  asset: { id: bigint; name: string; amount: bigint } | null
  fee: bigint
  method: string
  /** What the desk reads in the call (the minimum LP of an add, a lock's unlock date). */
  detail: string
  lastValid: bigint
}

export interface Parsed {
  file: GroupFile
  txns: algosdk.Transaction[]
  rows: Row[]
  problems: string[]
  out: bigint
  /** The cap this group was held to: POL_MAX_OUT for a recognised POL add, MAX_OUT otherwise. */
  cap: bigint
  kind: GroupKind
  lastValid: bigint
}

export const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
export const algo = (micro: bigint) => (Number(micro) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })
const eq = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((x, i) => x === b[i])
const text = (u: Uint8Array | undefined) => (u === undefined ? '' : new TextDecoder().decode(u))

const isPay = (t: algosdk.Transaction | undefined, to: string) =>
  t !== undefined && t.payment !== undefined && t.payment.receiver.toString() === to && t.payment.amount > 0n
const isAxfer = (t: algosdk.Transaction | undefined, asset: bigint, to: string, amount: 'positive' | 'zero') =>
  t !== undefined &&
  t.assetTransfer !== undefined &&
  t.assetTransfer.assetIndex === asset &&
  t.assetTransfer.receiver.toString() === to &&
  (amount === 'zero' ? t.assetTransfer.amount === 0n : t.assetTransfer.amount > 0n)
const isLpOptIn = (t: algosdk.Transaction | undefined) => isAxfer(t, POL_LP_ASA, TREASURY, 'zero')
const noOp = (t: algosdk.Transaction | undefined, app: bigint) =>
  t !== undefined && t.applicationCall !== undefined && t.applicationCall.appIndex === app && t.applicationCall.onComplete === algosdk.OnApplicationComplete.NoOpOC

/**
 * The group's kind, by its exact shape (anything more or less is 'other'):
 *   pol-add:  [LP opt-in,] axfer $QWOOP -> pool, pay -> pool, Tinyman add_liquidity("flexible", min) naming only the pool
 *   pol-lock: [pay -> locker, locker.optIn,] axfer LP -> locker, pay -> locker, locker.lock(unlockAt)
 */
export function groupKind(txns: algosdk.Transaction[]): GroupKind {
  const rest = isLpOptIn(txns[0]) ? txns.slice(1) : txns
  if (rest.length === 3) {
    const [x, p, c] = rest
    const a = c?.applicationCall
    if (
      isAxfer(x, QWOOP_ASA, TINYMAN_QWOOP_POOL, 'positive') &&
      isPay(p, TINYMAN_QWOOP_POOL) &&
      noOp(c, TINYMAN_APP) &&
      a !== undefined &&
      a.appArgs.length === 3 &&
      text(a.appArgs[0]) === 'add_liquidity' &&
      text(a.appArgs[1]) === 'flexible' &&
      a.appArgs[2]?.length === 8 &&
      a.accounts.length === 1 &&
      a.accounts[0]?.toString() === TINYMAN_QWOOP_POOL
    )
      return 'pol-add'
  }
  const lockPart = txns.length === 5 && isPay(txns[0], LOCKER_V2) && noOp(txns[1], LOCKER_V2_APP) && eq(txns[1]?.applicationCall?.appArgs[0], OPTIN_SELECTOR) && eq(txns[1]?.applicationCall?.appArgs[1], algosdk.bigIntToBytes(POL_LP_ASA, 8)) ? txns.slice(2) : txns
  if (lockPart.length === 3) {
    const [x, p, c] = lockPart
    if (isAxfer(x, POL_LP_ASA, LOCKER_V2, 'positive') && isPay(p, LOCKER_V2) && noOp(c, LOCKER_V2_APP) && eq(c?.applicationCall?.appArgs[0], LOCK_SELECTOR)) return 'pol-lock'
  }
  return 'other'
}

function detailOf(t: algosdk.Transaction): string {
  const a = t.applicationCall
  if (a === undefined) return ''
  if (a.appIndex === TINYMAN_APP && text(a.appArgs[0]) === 'add_liquidity' && a.appArgs[2]?.length === 8)
    return `add_liquidity ${text(a.appArgs[1])}, min ${algo(algosdk.bytesToBigInt(a.appArgs[2]))} LP`
  if (a.appIndex === LOCKER_V2_APP && eq(a.appArgs[0], LOCK_SELECTOR) && a.appArgs[1]?.length === 8) {
    const at = algosdk.bytesToBigInt(a.appArgs[1])
    return `lock until ${new Date(Number(at) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
  }
  if (a.appIndex === LOCKER_V2_APP && eq(a.appArgs[0], OPTIN_SELECTOR)) return 'locker opt-in to the LP'
  return ''
}

export function parseGroupFile(text: string): Parsed {
  const file = JSON.parse(text) as GroupFile
  const problems: string[] = []
  if (file.network !== 'mainnet') problems.push(`network is "${String(file.network)}", not mainnet`)
  if (!Array.isArray(file.txns) || file.txns.length === 0 || file.txns.length > 16) throw new Error('the file must hold 1 to 16 transactions')
  const txns = file.txns.map((t) => algosdk.decodeUnsignedTransaction(b64(t)))
  const rows: Row[] = []
  let out = 0n
  let lastValid = BigInt(Number.MAX_SAFE_INTEGER)
  const groups = new Set(txns.map((t) => (t.group ? toB64(t.group) : '')))
  if (txns.length > 1 && (groups.size !== 1 || groups.has(''))) problems.push('the transactions do not share one group id')
  if (txns.length > 1) {
    // the group id is the hash of the transactions without their group field
    const bare = txns.map((t) => {
      const m = t.toEncodingData()
      m.delete('grp')
      return algosdk.Transaction.fromEncodingData(m)
    })
    const again = algosdk.computeGroupID(bare)
    if (toB64(again) !== [...groups][0]) problems.push('the group id does not match the transactions')
  }
  const kind = groupKind(txns)
  txns.forEach((t, i) => {
    const sender = t.sender.toString()
    if (sender !== TREASURY) problems.push(`#${i + 1}: sender ${sender} is not the treasury`)
    if (toB64(t.genesisHash ?? new Uint8Array()) !== MAINNET_GENESIS) problems.push(`#${i + 1}: not a mainnet transaction`)
    if (t.rekeyTo !== undefined) problems.push(`#${i + 1}: REKEYS the account: refused`)
    if (t.payment?.closeRemainderTo !== undefined) problems.push(`#${i + 1}: CLOSES the account: refused`)
    const x = t.assetTransfer
    if (x !== undefined) {
      const to = x.receiver.toString()
      if (x.closeRemainderTo !== undefined) problems.push(`#${i + 1}: CLOSES an asset holding: refused`)
      if (x.assetSender !== undefined) problems.push(`#${i + 1}: a clawback transfer: refused`)
      if (x.assetIndex !== QWOOP_ASA && x.assetIndex !== POL_LP_ASA) problems.push(`#${i + 1}: moves asset ${x.assetIndex}: only $QWOOP and its Tinyman LP may move here`)
      else if (x.assetIndex === QWOOP_ASA && to !== TINYMAN_QWOOP_POOL) problems.push(`#${i + 1}: sends $QWOOP to ${to}: only the Tinyman pool $QWOOP may receive it here`)
      else if (x.assetIndex === POL_LP_ASA && to !== LOCKER_V2 && !(to === TREASURY && x.amount === 0n)) problems.push(`#${i + 1}: sends the LP to ${to}: only Locker v2 may receive it here`)
      if (kind === 'other') problems.push(`#${i + 1}: moves an asset outside the POL add or the LP lock: refused`)
    }
    if (t.type !== 'pay' && t.type !== 'appl' && t.type !== 'axfer') problems.push(`#${i + 1}: type ${t.type} not expected here`)
    const amount = t.payment?.amount ?? 0n
    out += amount + t.fee
    if (t.lastValid < lastValid) lastValid = t.lastValid
    const app = t.applicationCall
    const sel = app?.appArgs?.[0]
    const to = t.payment ? t.payment.receiver.toString() : x ? x.receiver.toString() : app ? `app ${app.appIndex.toString()}` : ''
    const label = app ? (app.appIndex === TINYMAN_APP ? 'Tinyman v2' : app.appIndex === LOCKER_V2_APP ? 'Locker v2' : '') : (LABELS[to] ?? '')
    rows.push({
      i: i + 1,
      type: t.type,
      sender,
      to,
      label,
      amount,
      asset: x ? { id: x.assetIndex, name: ASSET_NAMES[x.assetIndex.toString()] ?? `ASA ${x.assetIndex.toString()}`, amount: x.amount } : null,
      fee: t.fee,
      method: sel && sel.length >= 4 ? Array.from(sel.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('') : '',
      detail: detailOf(t),
      lastValid: t.lastValid,
    })
  })
  const cap = kind === 'pol-add' ? POL_MAX_OUT : MAX_OUT
  if (out > cap) problems.push(`the group takes ${algo(out)} ALGO out of the treasury, over the ${algo(cap)} ALGO cap of this desk${kind === 'pol-add' ? ' for the POL add' : ''}`)
  return { file, txns, rows, problems, out, cap, kind, lastValid }
}
