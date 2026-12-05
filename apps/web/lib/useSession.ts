'use client'

import { useWallet } from '@txnlab/use-wallet-react'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import algosdk from 'algosdk'
import { NETWORK } from './api'
import { GENESIS } from './chain'
import { social } from './social'

/**
 * The wallet session for writes (calls, likes, follows, reports). The wallet signs a 0 ALGO payment
 * to itself with fee 0 and a nonce in the note (it can never enter a block); the API checks it and
 * sets an httpOnly cookie. One store for the whole page, read once.
 */
type State = { address: string | null; loaded: boolean }
let state: State = { address: null, loaded: false }
let loading: Promise<void> | null = null
const subs = new Set<() => void>()
const set = (s: State) => {
  state = s
  for (const f of subs) f()
}
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => subs.delete(f)
}
const SERVER: State = { address: null, loaded: false }

function load(): Promise<void> {
  loading ??= social
    .session()
    .then((r) => set({ address: r.address, loaded: true }))
    .catch(() => set({ address: null, loaded: true }))
  return loading
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))

/**
 * The sign-in transaction is checked here before the wallet sees it, like every trade (lib/guard.ts):
 * a compromised API must not be able to slip a real payment, a close-out or a rekey into a "sign in"
 * prompt. It must be a 0 ALGO payment from the account to itself, fee 0 (so no block takes it),
 * alone, on this site's network, with the nonce note.
 */
export function checkSignIn(blob: Uint8Array, me: string, nonce: string, network: string = NETWORK): void {
  let t: algosdk.Transaction
  try {
    t = algosdk.decodeUnsignedTransaction(blob)
  } catch {
    throw new Error('The sign-in request is not a transaction the site can read. Nothing was signed.')
  }
  const p = t.payment
  const ok =
    t.type === algosdk.TransactionType.pay &&
    p !== undefined &&
    t.sender.toString() === me &&
    p.receiver.toString() === me &&
    p.amount === 0n &&
    t.fee === 0n &&
    p.closeRemainderTo === undefined &&
    t.rekeyTo === undefined &&
    t.group === undefined
  if (!ok) throw new Error('The sign-in request was not a free 0 ALGO note to yourself, so the site refused it. Nothing was signed.')
  const note = new TextDecoder().decode(t.note)
  if (!note.includes(`
address: ${me}
nonce: ${nonce}
`) || !note.endsWith('This transaction pays nothing and is never sent.')) throw new Error('The sign-in request has an unexpected note, so the site refused it. Nothing was signed.')
  const gh = GENESIS[network]
  if (gh !== undefined && toB64(t.genesisHash ?? new Uint8Array()) !== gh) throw new Error('The sign-in request is for another Algorand network. Nothing was signed.')
}

export function useSession() {
  const { activeAddress, signTransactions } = useWallet()
  const s = useSyncExternalStore(subscribe, () => state, () => SERVER)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => void load(), [])

  const signIn = useCallback(async (): Promise<boolean> => {
    if (!activeAddress || busy) return false
    setBusy(true)
    setError(null)
    try {
      const n = await social.nonce(activeAddress)
      const blob = b64(n.txn)
      checkSignIn(blob, activeAddress, n.nonce)
      const signed = await signTransactions([blob], [0])
      const mine = signed[0]
      if (!mine) throw new Error('The wallet did not sign.')
      const r = await social.verify(n.nonce, toB64(mine))
      set({ address: r.address, loaded: true })
      return true
    } catch (e) {
      const m = (e as Error).message ?? ''
      setError(/4001|reject|cancel|closed/i.test(m) ? 'You cancelled in the wallet.' : m || 'Could not sign in. Try again.')
      return false
    } finally {
      setBusy(false)
    }
  }, [activeAddress, busy, signTransactions])

  const signOut = useCallback(async () => {
    await social.logout().catch(() => undefined)
    set({ address: null, loaded: true })
  }, [])

  // a session for another account than the connected wallet does not count: sign in again
  const address = s.address !== null && s.address === activeAddress ? s.address : null
  return { address, loaded: s.loaded, wallet: activeAddress ?? null, signIn, signOut, busy, error }
}
