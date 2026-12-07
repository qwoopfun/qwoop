import { PACT_MAINNET } from '@qwoop/market'
import { describe, expect, it } from 'vitest'
import { PACT_VAULT_MAINNET } from '../lib/apps'

describe('Pact ids', () => {
  it('lib/apps.ts writes out the same vault as packages/market', () => {
    expect(PACT_VAULT_MAINNET).toEqual({ vault: PACT_MAINNET.vault, vaultAddress: PACT_MAINNET.vaultAddress })
  })
})
