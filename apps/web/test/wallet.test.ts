import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { PERSIST_KEY, persistedAddress } from '../lib/wallet'

describe('persistedAddress', () => {
  const a = algosdk.generateAccount().addr.toString()
  const b = algosdk.generateAccount().addr.toString()
  // use-wallet 5's saved state, as WalletManager.savePersistedState writes it
  const saved = (activeWallet: string | null, wallets: Record<string, unknown>) => JSON.stringify({ wallets, activeWallet, activeNetwork: 'testnet', customNetworkConfigs: {} })

  it('reads the active wallet’s active account', () => {
    const raw = saved('pera', { pera: { accounts: [{ name: 'x', address: b }, { name: 'y', address: a }], activeAccount: { name: 'y', address: a } }, lute: { accounts: [{ name: 'z', address: b }], activeAccount: { name: 'z', address: b } } })
    expect(persistedAddress(raw)).toBe(a)
  })

  it('is null without a saved, connected, well-formed account', () => {
    for (const raw of [null, '', 'not json', '[]', '{}', saved(null, {}), saved('pera', {}), saved('pera', { pera: { accounts: [], activeAccount: null } }), saved('pera', { pera: { accounts: [], activeAccount: { address: 'abc' } } }), saved('pera', { pera: { accounts: [], activeAccount: { address: 42 } } })]) {
      expect(persistedAddress(raw)).toBeNull()
    }
  })

  it('names the key use-wallet itself saves under (a use-wallet upgrade that moves it fails here)', () => {
    const dist = dirname(createRequire(import.meta.url).resolve('@txnlab/use-wallet'))
    const keys = readdirSync(dist)
      .filter((f) => f.endsWith('.js'))
      .flatMap((f) => [...readFileSync(join(dist, f), 'utf8').matchAll(/const LOCAL_STORAGE_KEY = "([^"]+)"/g)].map((m) => m[1]))
    expect(keys).toEqual([PERSIST_KEY])
  })
})
