import algosdk from 'algosdk'

/** The only account this desk signs for: the treasury (a Falcon account in Pera). */
export const TREASURY = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
/** Algorand mainnet's genesis hash. */
export const MAINNET_GENESIS = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
/** A sanity cap on what one group may take out of the treasury, fees included (µALGO). */
export const MAX_OUT = 30_000_000n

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
  amount: bigint
  fee: bigint
  method: string
  lastValid: bigint
}

export interface Parsed {
  file: GroupFile
  txns: algosdk.Transaction[]
  rows: Row[]
  problems: string[]
  out: bigint
  lastValid: bigint
}

export const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
export const algo = (micro: bigint) => (Number(micro) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })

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
  txns.forEach((t, i) => {
    const sender = t.sender.toString()
    if (sender !== TREASURY) problems.push(`#${i + 1}: sender ${sender} is not the treasury`)
    if (toB64(t.genesisHash ?? new Uint8Array()) !== MAINNET_GENESIS) problems.push(`#${i + 1}: not a mainnet transaction`)
    if (t.rekeyTo !== undefined) problems.push(`#${i + 1}: REKEYS the account: refused`)
    if (t.payment?.closeRemainderTo !== undefined) problems.push(`#${i + 1}: CLOSES the account: refused`)
    if (t.assetTransfer !== undefined) problems.push(`#${i + 1}: moves an asset: not expected here`)
    if (t.type !== 'pay' && t.type !== 'appl') problems.push(`#${i + 1}: type ${t.type} not expected here`)
    const amount = t.payment?.amount ?? 0n
    out += amount + t.fee
    if (t.lastValid < lastValid) lastValid = t.lastValid
    const app = t.applicationCall
    const sel = app?.appArgs?.[0]
    rows.push({
      i: i + 1,
      type: t.type,
      sender,
      to: t.payment ? t.payment.receiver.toString() : app ? `app ${app.appIndex.toString()}` : '',
      amount,
      fee: t.fee,
      method: sel && sel.length >= 4 ? Array.from(sel.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('') : '',
      lastValid: t.lastValid,
    })
  })
  if (out > MAX_OUT) problems.push(`the group takes ${algo(out)} ALGO out of the treasury, over the ${algo(MAX_OUT)} ALGO cap of this desk`)
  return { file, txns, rows, problems, out, lastValid }
}

