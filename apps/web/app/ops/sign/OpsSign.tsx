'use client'

import algosdk from 'algosdk'
import { useMemo, useState } from 'react'
import { ConnectButton } from '@/components/Wallet'
import { NETWORK } from '@/lib/api'
import { TREASURY, algo, parseGroupFile, toB64 } from '@/lib/opsGroup'
import { useWallet } from '@/lib/wallet'

export function OpsSign() {
  const w = useWallet()
  const [text, setText] = useState('')
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string[]>([])
  const parsed = useMemo(() => {
    if (text.trim() === '') return null
    try {
      return parseGroupFile(text)
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e))
    }
  }, [text])

  const ok = parsed !== null && !(parsed instanceof Error) && parsed.problems.length === 0
  const isTreasury = w.activeAddress === TREASURY
  const onMainnet = NETWORK === 'mainnet'

  async function signAndSend() {
    if (!ok || !isTreasury || !onMainnet || !checked || parsed instanceof Error || parsed === null) return
    setBusy(true)
    const say = (s: string) => setLog((l) => [...l, s])
    try {
      const algod = w.algodClient
      if (algod === null) throw new Error('the wallet is not loaded yet')
      const status = await algod.status().do()
      if (status.lastRound > parsed.lastValid) throw new Error(`the group expired at round ${parsed.lastValid} (now ${status.lastRound}): build it again`)
      const blobs = parsed.txns.map((t) => algosdk.encodeUnsignedTransaction(t))
      say('asking the wallet to sign…')
      const signed = await w.signTransactions(blobs)
      if (signed.length !== blobs.length || signed.some((s) => s === null)) throw new Error('the wallet did not sign every transaction')
      // the wallet must have signed exactly what was built
      signed.forEach((s, i) => {
        const got = algosdk.encodeUnsignedTransaction(algosdk.decodeSignedTransaction(s as Uint8Array).txn)
        if (toB64(got) !== toB64(blobs[i] ?? new Uint8Array())) throw new Error(`#${i + 1}: the wallet signed something else: nothing sent`)
      })
      say('sending…')
      await algod.sendRawTransaction(signed as Uint8Array[]).do()
      const first = parsed.txns[0]?.txID() ?? ''
      const res = await algosdk.waitForConfirmation(algod, first, 10)
      say(`confirmed in round ${res.confirmedRound?.toString() ?? '?'}`)
      for (const t of parsed.txns) say(`tx ${t.txID()}: https://explorer.perawallet.app/tx/${t.txID()}`)
    } catch (e) {
      say(`stopped: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      {!onMainnet && <p className="err">This server runs on {NETWORK}, not mainnet: start it with NEXT_PUBLIC_QWOOP_NETWORK=mainnet. Signing is off.</p>}
      <p className="fine">Network: {NETWORK}. Local only. Paste the JSON file the CLI wrote (contracts/deploy). Nothing is sent before you sign in Pera.</p>
      <textarea value={text} onChange={(e) => (setText(e.target.value), setChecked(false), setLog([]))} rows={6} style={{ width: '100%' }} placeholder='{"network":"mainnet","txns":[...]}' />
      {parsed instanceof Error && <p className="err">Cannot read the file: {parsed.message}</p>}
      {parsed !== null && !(parsed instanceof Error) && (
        <>
          {parsed.file.purpose && <h2>{parsed.file.purpose}</h2>}
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>type</th>
                <th>to</th>
                <th>amount</th>
                <th>fee</th>
                <th>method</th>
                <th>what the desk reads</th>
                <th>what the CLI says</th>
              </tr>
            </thead>
            <tbody>
              {parsed.rows.map((r) => (
                <tr key={r.i}>
                  <td>{r.i}</td>
                  <td>{r.type}</td>
                  <td style={{ wordBreak: 'break-all' }}>
                    {r.label && <b>{r.label}</b>}
                    {r.label && <br />}
                    <span className="fine">{r.to}</span>
                  </td>
                  <td>{r.asset ? `${algo(r.asset.amount)} ${r.asset.name} (ASA ${r.asset.id.toString()})` : `${algo(r.amount)} ALGO`}</td>
                  <td>{algo(r.fee)}</td>
                  <td>{r.method}</td>
                  <td>{r.detail}</td>
                  <td>{parsed.file.summary?.[r.i - 1] ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            {parsed.kind === 'pol-add' && <>Recognised: the treasury&apos;s liquidity add to the Tinyman pool $QWOOP (cap {algo(parsed.cap)} ALGO). </>}
            {parsed.kind === 'pol-lock' && <>Recognised: the lock of the treasury&apos;s LP in Locker v2. </>}
            Out of the treasury, fees included: <b>{algo(parsed.out)} ALGO</b>. Valid until round {parsed.lastValid.toString()}.
          </p>
          {parsed.problems.length > 0 && (
            <ul className="err">
              {parsed.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {!isTreasury && (
        <div>
          <p className="fine">Connect the treasury account ({TREASURY.slice(0, 6)}…{TREASURY.slice(-6)}) in Pera.</p>
          <ConnectButton label="Connect the treasury" />
          {w.activeAddress && <p className="err">Connected: {w.activeAddress}. That is not the treasury.</p>}
        </div>
      )}
      {ok && isTreasury && (
        <p>
          <label>
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> I checked every line above.
          </label>
        </p>
      )}
      <button type="button" disabled={!ok || !isTreasury || !onMainnet || !checked || busy} onClick={signAndSend}>
        Sign in Pera and send
      </button>
      {log.length > 0 && (
        <pre style={{ whiteSpace: 'pre-wrap' }}>{log.join('\n')}</pre>
      )}
    </section>
  )
}
