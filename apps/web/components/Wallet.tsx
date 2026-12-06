'use client'

import Link from 'next/link'
import { type ComponentType, useEffect, useRef, useState } from 'react'
import { LIVE } from '@/lib/api'
import { shortAddress, walletName } from '@/lib/format'
import { captureRef } from '@/lib/referral'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { ensureWallet, hasSavedWallet, preloadWallet, useWallet, useWalletWanted, walletLoadFailed } from '@/lib/wallet'
import { Icon, WalletDot } from './bits'
import { Name } from './Name'

/**
 * Wallet connection. The wallet stack (use-wallet, Pera, Lute, algosdk) is not part of the page: it
 * loads when someone opens the wallet menu, after the page has settled when the browser kept a
 * connected wallet, or on the pages that trade (lib/wallet.ts, components/WalletRuntime.tsx). It
 * mounts next to the page, never around it, so loading it does not remount anything.
 */
export function Wallets({ children }: { children: React.ReactNode }) {
  const wanted = useWalletWanted()
  const [Runtime, setRuntime] = useState<ComponentType | null>(null)
  // a referral link's code is kept on the first page the visitor opens (lib/referral.ts)
  useEffect(() => captureRef(), [])
  // a wallet connected on an earlier visit: reconnect once the page has settled
  useEffect(() => {
    if (LIVE && hasSavedWallet()) preloadWallet()
  }, [])
  useEffect(() => {
    if (!LIVE || !wanted || Runtime) return
    let live = true
    import('./WalletRuntime').then(
      (m) => {
        if (live) setRuntime(() => m.default)
      },
      (e: unknown) => walletLoadFailed(e),
    )
    return () => {
      live = false
    }
  }, [wanted, Runtime])
  return (
    <>
      {children}
      {Runtime ? <Runtime /> : null}
    </>
  )
}

/**
 * Falcon (Pera Quantum) accounts sign with a Falcon-1024 signature (pqsig), natively or inside
 * a logicsig that carries one: the API adds their extra fee. A plain logicsig is not Falcon.
 * False until the wallet stack has loaded.
 */
export function useIsFalcon(): boolean {
  return useWallet().falcon
}

/** The wallet button of the rail: connect, the account's name, disconnect. */
const OPEN_EVENT = 'qwoop:connect'

/** Opens the wallet menu from anywhere (the trade panel, the launch form). */
export function openWallet(): void {
  window.dispatchEvent(new Event(OPEN_EVENT))
}

/** A button that opens the wallet menu, for the places that need a wallet to go on. */
export function ConnectButton({ label = 'Connect a wallet' }: { label?: string }) {
  return (
    <button type="button" className="btn btn-brand wide" onClick={openWallet}>
      {label}
    </button>
  )
}

/**
 * The home's connect button, top right next to "How Qwoop works": opens the wallet menu, or once a
 * wallet is connected shows it and links to its profile. Off in the demo.
 */
export function TopConnect() {
  const { activeAddress } = useWallet()
  if (!LIVE) return null
  if (activeAddress)
    return (
      <Link prefetch={false} href={`/u/${activeAddress}`} className="topconnect on" title={activeAddress}>
        <WalletDot address={activeAddress} />
        <span className="topconnect-name">
          <Name address={activeAddress} />
        </span>
      </Link>
    )
  return (
    <button type="button" className="topconnect" onClick={openWallet}>
      Connect
    </button>
  )
}

export function WalletButton() {
  if (!LIVE) {
    return (
      <span className="off" role="img" aria-label="Wallet (connects when the app runs on chain)" title="Wallets connect when the app runs on chain">
        <Icon name="wallet" />
      </span>
    )
  }
  return <WalletMenu />
}

function WalletMenu() {
  const { wallets, activeAddress, activeWallet, ready } = useWallet()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  // focus moves into the dialog, Tab stays inside, Escape closes, and focus returns to what opened it
  const pop = useFocusTrap<HTMLDivElement>(open, { onEscape: () => setOpen(false) })
  // a connection under way: Pera's own modal sits outside the popover, so a click in it must not close it
  const connecting = useRef(false)

  /**
   * `auto`: started by the wallet button itself (Pera first, its QR at once). Closing Pera's modal
   * then just leaves the wallet list behind it, without a "cancelled" line; real errors still show.
   * The wallet stack loads here if it has not yet, and the wallet's own code when a connection
   * starts, never before.
   */
  const connect = async (id: string, auto = false) => {
    if (connecting.current) return
    connecting.current = true
    setBusy(id)
    setError(null)
    try {
      const w = (await ensureWallet()).wallets.find((x) => x.id === id)
      if (!w) return
      await w.connect()
      w.setActive()
      setOpen(false)
    } catch (e) {
      const cancelled = /closed|cancel/i.test((e as Error).message ?? '')
      setError(auto && cancelled ? null : cancelled ? 'Connection cancelled.' : 'Could not connect. Open the wallet and try again.')
    } finally {
      connecting.current = false
      setBusy(null)
    }
  }

  /** Opens the menu; with no wallet connected, Pera's connection starts at once behind it. */
  const show = () => {
    setOpen(true)
    if (!activeAddress) void connect('pera', true)
    // a saved wallet shown before the stack loaded: load it now, for Disconnect
    else void ensureWallet().catch(() => undefined)
  }
  // the window event outlives renders: it calls the latest `show`
  const showRef = useRef(show)
  useEffect(() => {
    showRef.current = show
  })

  useEffect(() => {
    const onOpen = () => showRef.current()
    window.addEventListener(OPEN_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_EVENT, onOpen)
  }, [])

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (connecting.current) return
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  return (
    <div className="wallet" ref={box}>
      <button className={`wallet-btn ${activeAddress ? 'on' : ''}`} onClick={() => (open ? setOpen(false) : show())} aria-haspopup="dialog" aria-expanded={open} aria-label={activeAddress ? `Wallet: ${walletName(activeAddress)}` : 'Connect a wallet'} title={activeAddress ? walletName(activeAddress) : 'Connect a wallet'}>
        {activeAddress ? <WalletDot address={activeAddress} /> : <Icon name="wallet" />}
      </button>
      {open && (
        <div ref={pop} className="wallet-pop" role="dialog" aria-label={activeAddress ? 'Your wallet' : 'Connect a wallet'}>
          {activeAddress ? (
            <>
              <Link prefetch={false} className="wallet-who" href={`/u/${activeAddress}`} onClick={() => setOpen(false)} title="Your public profile">
                <WalletDot address={activeAddress} />
                <span>
                  <b>
                    <Name address={activeAddress} />
                  </b>
                  <span className="fine tnum">{shortAddress(activeAddress)}</span>
                </span>
              </Link>
              <Link prefetch={false} className="btn wide" href={`/u/${activeAddress}`} onClick={() => setOpen(false)}>
                Your profile
              </Link>
              <Link className="btn wide" href="/me" onClick={() => setOpen(false)}>
                Your tokens
              </Link>
              <Link className="btn wide" href="/referral" onClick={() => setOpen(false)}>
                Referral link
              </Link>
              <button
                className="btn wide"
                onClick={() =>
                  void navigator.clipboard.writeText(activeAddress).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1_500)
                  })
                }
              >
                <span aria-live="polite">{copied ? 'Copied' : 'Copy address'}</span>
              </button>
              <button
                className="btn wide"
                onClick={() =>
                  void ensureWallet()
                    .then((w) => w.activeWallet?.disconnect())
                    .then(() => setOpen(false))
                    .catch(() => undefined)
                }
              >
                Disconnect{activeWallet ? ` ${activeWallet.metadata.name}` : ''}
              </button>
            </>
          ) : (
            <>
              <h2>Connect a wallet</h2>
              {!ready && wallets.length === 0 && <p className="fine">Loading wallets…</p>}
              {wallets.map((w) => (
                <button key={w.id} className="btn wide wallet-opt" onClick={() => void connect(w.id)} disabled={busy !== null}>
                  {/* the wallet's own icon, a data: URI shipped in its adapter */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={w.metadata.icon} alt="" width={22} height={22} />
                  {busy === w.id ? 'Waiting for the wallet…' : w.metadata.name}
                </button>
              ))}
              {error && (
                <p className="fine dn" role="alert">
                  {error}
                </p>
              )}
              <p className="fine">Your keys stay in your wallet. Qwoop never sees them and cannot move your funds.</p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
