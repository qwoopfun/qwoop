import { describe, expect, it } from 'vitest'
import { type ChainFacts, type NetworkUse, networkSection, parseAddressList } from '../src/stats.js'

/** The network section of /stats without a database: the sums from the chain facts, and the exclusion list. */
const A = (c: string) => c.repeat(58)
const use: NetworkUse = { since: new Date('2026-12-05T00:00:00Z'), wallets: 3, falconWallets: 1, actions: 9, falconActions: 2, sponsored: { groups: 4, fees: 12_000n }, excludedWallets: 2 }

function facts(over: Partial<ChainFacts> = {}): ChainFacts {
  return {
    at: new Date('2026-12-18T18:00:00Z'),
    factories: [
      { appId: 1n, address: A('F'), algo: 48_000_000_000n, minBalance: 14_000_000n, online: true, stake: 48_000_000_000n, incentiveEligible: true, voteLastValid: 71_695_874n },
      { appId: 5n, address: A('G'), algo: 2_000_000n, minBalance: 100_000n, online: false, stake: 0n, incentiveEligible: false, voteLastValid: null },
    ],
    factoriesTotal: 48_002_000_000n,
    buyback: { appId: 2n, address: A('B'), algo: 200_000n },
    treasury: { address: A('Y'), algo: 2_500_000_000n },
    rewards: { appId: 7n, address: A('R'), algo: 300_000n, apps: [{ appId: 7n, address: A('R'), algo: 100_000n }, { appId: 8n, address: A('S'), algo: 200_000n }] },
    orders: { appId: 9n, address: A('O'), algo: 500_248_100n },
    locker: { appId: 10n, address: A('L'), algo: 382_000n },
    ...over,
  }
}

describe('networkSection', () => {
  it('counts only the online factories as stake, and every Qwoop app account as held, the treasury apart', () => {
    const s = networkSection(facts(), use)
    expect(s.online).toEqual({ stake: 48_000_000_000n, accounts: [{ appId: 1n, address: A('F'), stake: 48_000_000_000n, incentiveEligible: true, voteLastValid: 71_695_874n }] })
    expect(s.held.parts.map((p) => [p.kind, p.appId])).toEqual([
      ['curves', 1n],
      ['curves', 5n],
      ['orders', 9n],
      ['buyback', 2n],
      ['cashback', 7n],
      ['cashback', 8n],
      ['locker', 10n],
    ])
    // the treasury is a wallet, not a contract: its 2,500 ALGO are not in the sum
    expect(s.held.total).toBe(48_000_000_000n + 2_000_000n + 500_248_100n + 200_000n + 100_000n + 200_000n + 382_000n)
    expect(s.use).toBe(use)
    expect(s.sponsor).toBeNull()
    expect(networkSection(facts(), use, A('Z')).sponsor).toBe(A('Z'))
    expect(s.at).toEqual(new Date('2026-12-18T18:00:00Z'))
  })

  it('shows no stake when no factory is online, and leaves out the apps that are not configured', () => {
    const offline = facts({ orders: null, locker: null, rewards: null })
    offline.factories = offline.factories.map((f) => ({ ...f, online: false, stake: 0n }))
    const s = networkSection(offline, use)
    expect(s.online).toEqual({ stake: 0n, accounts: [] })
    expect(s.held.parts.map((p) => p.kind)).toEqual(['curves', 'curves', 'buyback'])
  })
})

describe('parseAddressList (QWOOP_STATS_EXCLUDE)', () => {
  const valid = 'JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4'
  const other = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'

  it('reads a comma-separated list, trims it and drops repeats; unset or empty is no wallet', () => {
    expect(parseAddressList(` ${valid} ,${other},${valid},`, 'X')).toEqual([valid, other])
    expect(parseAddressList(undefined, 'X')).toEqual([])
    expect(parseAddressList(' , ', 'X')).toEqual([])
  })

  it('stops the start on anything that is not a canonical address', () => {
    expect(() => parseAddressList('nope', 'QWOOP_STATS_EXCLUDE')).toThrow(/QWOOP_STATS_EXCLUDE: "nope"/)
    // a checksum error
    expect(() => parseAddressList(`${valid.slice(0, -1)}A`, 'X')).toThrow(/not an Algorand address/)
    // lowercase is another spelling of the same account: refused, as everywhere in the API
    expect(() => parseAddressList(valid.toLowerCase(), 'X')).toThrow(/not an Algorand address/)
  })
})
