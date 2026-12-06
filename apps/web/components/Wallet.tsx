'use client'

import { lute } from '@galaxypay/use-wallet-lute'
import { pera } from '@perawallet/use-wallet-pera'
import { NetworkConfigBuilder, WalletManager, WalletProvider, useWallet } from '@txnlab/use-wallet-react'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { LIVE, NETWORK } from '@/lib/api'
import { isFalconSignature } from '@/lib/falcon'
import { shortAddress, walletName } from '@/lib/format'
import { captureRef } from '@/lib/referral'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { Icon, WalletDot } from './bits'
import { Name } from './Name'

/**
 * Wallet connection with use-wallet 5.4: Pera (its
 * own adapter, the beta that reports Falcon accounts) and Lute. Defly is left out: its adapter
 * still ships WalletConnect v1, with known high-severity advisories and no fix.
 * The wallets' code loads only when someone opens the connect dialog's wallet.
 */
function makeManager(): WalletManager {
  return new WalletManager({
    wallets: [pera({ compactMode: true }), lute({ siteName: 'Qwoop' })],
    networks: new NetworkConfigBuilder().build(),
    defaultNetwork: NETWORK,
  })
}

export function Wallets({ children }: { children: React.ReactNode }) {
  const [manager] = useState(makeManager)
  // a referral link's code is kept on the first page the visitor opens (lib/referral.ts)
  useEffect(() => captureRef(), [])
  if (!LIVE) return <>{children}</>
  return <WalletProvider manager={manager}>{children}</WalletProvider>
}

/**
 * Falcon (Pera Quantum) accounts sign with a Falcon-1024 signature (pqsig), natively or inside
 * a logicsig that carries one: the API adds their extra fee. A plain logicsig is not Falcon.
 */
export function useIsFalcon(): boolean {
  const { activeAccount } = useWallet()
  return isFalconSignature(activeAccount?.emptySignature)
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
  const { wallets, activeAddress, activeWallet } = useWallet()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  // focus moves into the dialog, Tab stays inside, Escape closes, and focus returns to what opened it
  const pop = useFocusTrap<HTMLDivElement>(open, { onEscape: () => setOpen(false) })

  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener(OPEN_EVENT, show)
    return () => window.removeEventListener(OPEN_EVENT, show)
  }, [])

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const connect = async (id: string) => {
    const w = wallets.find((x) => x.id === id)
    if (!w) return
    setBusy(id)
    setError(null)
    try {
      await w.connect()
      w.setActive()
      setOpen(false)
    } catch (e) {
      setError((e as Error).message?.includes('closed') ? 'Connection cancelled.' : 'Could not connect. Open the wallet and try again.')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="wallet" ref={box}>
      <button className={`wallet-btn ${activeAddress ? 'on' : ''}`} onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} aria-label={activeAddress ? `Wallet: ${walletName(activeAddress)}` : 'Connect a wallet'} title={activeAddress ? walletName(activeAddress) : 'Connect a wallet'}>
        {activeAddress ? <WalletDot address={activeAddress} /> : <Icon name="wallet" />}
      </button>
      {open && (
        <div ref={pop} className="wallet-pop" role="dialog" aria-label={activeAddress ? 'Your wallet' : 'Connect a wallet'}>
          {activeAddress ? (
            <>
              <p className="wallet-who">
                <WalletDot address={activeAddress} />
                <span>
                  <b>
                    <Name address={activeAddress} />
                  </b>
                  <span className="fine tnum">{shortAddress(activeAddress)}</span>
                </span>
              </p>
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
              <button className="btn wide" onClick={() => void activeWallet?.disconnect().then(() => setOpen(false))}>
                Disconnect {activeWallet?.metadata.name}
              </button>
            </>
          ) : (
            <>
              <h2>Connect a wallet</h2>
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
