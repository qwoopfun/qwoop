'use client'

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { social } from './social'
import { ensureWallet, useWallet } from './wallet'

/**
 * The wallet session for writes (calls, likes, follows, reports). The wallet signs a 0 ALGO payment
 * to itself with fee 0 and a nonce in the note (it can never enter a block); the API checks it and
 * sets an httpOnly cookie. One store for the whole page, read once. The sign-in transaction is checked
 * before the wallet sees it (lib/signInGuard.ts), like every trade.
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

export function useSession() {
  const { activeAddress } = useWallet()
  const s = useSyncExternalStore(subscribe, () => state, () => SERVER)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => void load(), [])

  const signIn = useCallback(async (): Promise<boolean> => {
    if (!activeAddress || busy) return false
    setBusy(true)
    setError(null)
    try {
      // the loaded wallet's active account signs (the address shown may come from the saved state,
      // lib/wallet.ts); the check and algosdk load with the first sign-in (lib/signInGuard.ts)
      const [{ checkSignIn }, wallet] = await Promise.all([import('./signInGuard'), ensureWallet()])
      const me = wallet.activeAddress
      if (!me) throw new Error('Connect a wallet first.')
      const n = await social.nonce(me)
      const blob = b64(n.txn)
      // checked before the wallet sees it
      checkSignIn(blob, me, n.nonce)
      const signed = await wallet.signTransactions([blob], [0])
      const mine = signed[0] as Uint8Array | string | number[] | null | undefined
      if (!mine || mine.length === 0) throw new Error('The wallet did not sign.')
      // a wallet bridge may hand the bytes back as base64 or as a plain array: send them as bytes either way
      const bytes = typeof mine === 'string' ? b64(mine) : mine instanceof Uint8Array ? mine : Uint8Array.from(mine)
      const r = await social.verify(n.nonce, toB64(bytes))
      set({ address: r.address, loaded: true })
      return true
    } catch (e) {
      const m = (e as Error).message ?? ''
      setError(/4001|reject|cancel|closed/i.test(m) ? 'You cancelled in the wallet.' : m || 'Could not sign in. Try again.')
      return false
    } finally {
      setBusy(false)
    }
  }, [activeAddress, busy])

  const signOut = useCallback(async () => {
    await social.logout().catch(() => undefined)
    set({ address: null, loaded: true })
  }, [])

  // a session for another account than the connected wallet does not count: sign in again
  const address = s.address !== null && s.address === activeAddress ? s.address : null
  return { address, loaded: s.loaded, wallet: activeAddress ?? null, signIn, signOut, busy, error }
}
