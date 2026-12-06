'use client'

import { lute } from '@galaxypay/use-wallet-lute'
import { pera } from '@perawallet/use-wallet-pera'
import { NetworkConfigBuilder, WalletManager, WalletProvider, useWallet } from '@txnlab/use-wallet-react'
import { useEffect, useRef, useState } from 'react'
import { NETWORK } from '@/lib/api'
import { isFalconSignature } from '@/lib/falcon'
import { publishWallet } from '@/lib/wallet'

/**
 * The wallet stack, loaded on demand (lib/wallet.ts): use-wallet 5.4 with Pera (its own adapter,
 * the beta that reports Falcon accounts) and Lute. Defly is left out: its adapter still ships
 * WalletConnect v1, with known high-severity advisories and no fix. The wallets' own code loads
 * only when a connection starts. It renders nothing: it publishes the wallet to lib/wallet.ts, so
 * mounting it later never remounts the page.
 */
function makeManager(): WalletManager {
  return new WalletManager({
    wallets: [pera({ compactMode: true }), lute({ siteName: 'Qwoop' })],
    networks: new NetworkConfigBuilder().build(),
    defaultNetwork: NETWORK,
  })
}

// one manager for the page's life, even if this component mounts twice (React's strict mode)
let manager: WalletManager | null = null

export default function WalletRuntime() {
  const [m] = useState(() => (manager ??= makeManager()))
  return (
    <WalletProvider manager={m}>
      <Bridge />
    </WalletProvider>
  )
}

function Bridge() {
  const w = useWallet()
  const falcon = isFalconSignature(w.activeAccount?.emptySignature)
  // the latest signer: it follows the active wallet
  const sign = useRef(w.signTransactions)
  useEffect(() => {
    sign.current = w.signTransactions
  })
  const { isReady, activeAddress, algodClient, wallets, activeWallet } = w
  useEffect(() => {
    publishWallet({ ready: isReady, activeAddress, falcon, algodClient, wallets, activeWallet, signTransactions: (g, i) => sign.current(g, i) })
  }, [isReady, activeAddress, falcon, algodClient, wallets, activeWallet])
  useEffect(() => () => publishWallet(null), [])
  return null
}
