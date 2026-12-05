import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import type { LaunchDetail, LaunchSummary } from '../lib/api'
import { detailView, summaryView } from '../lib/live'
import { isTeamLaunch, notOfficial, officialFor, teamFor } from '../lib/reserved'

describe('notOfficial', () => {
  it('names the well-known ticker a token copies', () => {
    expect(notOfficial('USDC', 'Frog')).toBe('USDC')
    expect(notOfficial('FROG', 'Algorand')).toBe('ALGO')
    expect(notOfficial('wUSDC', 'Frog')).toBe('USDC')
    expect(notOfficial('FROG', 'Slow Neon Frog')).toBeNull()
  })

  it('leaves the one official token alone, and only for its own ticker', () => {
    const official = { QWOOP: '123' }
    expect(notOfficial('QWOOP', 'Qwoop', '123', official)).toBeNull()
    expect(notOfficial('QWOOP', 'Qwoop', '124', official)).toBe('QWOOP')
    expect(notOfficial('USDC', 'Qwoop', '123', official)).toBe('USDC')
    expect(notOfficial('QWOOP', 'Qwoop', null, official)).toBe('QWOOP')
  })

  it('knows the real assets of each network, and only there', () => {
    const main = officialFor('mainnet')
    expect(main.USDC).toBe('31566704')
    expect(main.goBTC).toBe('386192725')
    expect(notOfficial('USDC', 'USD Coin', '31566704', main)).toBeNull()
    expect(notOfficial('USDC', 'USD Coin', '10458941', main)).toBe('USDC')
    const test = officialFor('testnet')
    expect(notOfficial('USDC', 'USDC', '10458941', test)).toBeNull()
    expect(notOfficial('USDC', 'USDC', '31566704', test)).toBe('USDC')
    expect(officialFor('localnet')).toEqual({})
    expect(officialFor('mainnet', '999').QWOOP).toBe('999')
  })

  describe('the team launch of $QWOOP, before its ASA id is set', () => {
    const TEAM = algosdk.encodeAddress(new Uint8Array(32).fill(7))
    const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(8))
    const team = teamFor(TEAM, [1001n, 1002n])
    const ours = { creator: TEAM, factoryAppId: '1002' }

    it("leaves the team account's QWOOP on one of our factories alone", () => {
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, ours, team)).toBeNull()
      expect(notOfficial('QWOOP', 'Qwoop', undefined, {}, { creator: TEAM, factoryAppId: '1001' }, team)).toBeNull()
      expect(isTeamLaunch(ours, team)).toBe(true)
    })

    it('still marks a QWOOP from anyone else', () => {
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: OTHER, factoryAppId: '1002' }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: TEAM.toLowerCase(), factoryAppId: '1002' }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { factoryAppId: '1002' }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, {}, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: ` ${TEAM}`, factoryAppId: '1002' }, team)).toBe('QWOOP')
      expect(notOfficial('FROG', 'Qwoop', '777', {}, { creator: OTHER, factoryAppId: '1002' }, team)).toBe('QWOOP')
    })

    it('needs the exact QWOOP ticker, even from the team account', () => {
      expect(notOfficial('FROG', 'Qwoop', '777', {}, ours, team)).toBe('QWOOP')
      expect(notOfficial('QW00P', 'Qwoop', '777', {}, ours, team)).toBe('QWOOP')
      expect(notOfficial('FROG', 'QW00P', '777', {}, ours, team)).toBe('QWOOP')
    })

    it('covers only QWOOP, never another reserved ticker', () => {
      expect(notOfficial('USDC', 'USD Coin', '777', {}, ours, team)).toBe('USDC')
      expect(notOfficial('FROG', 'Algorand', '777', {}, ours, team)).toBe('ALGO')
      expect(notOfficial('FROG', 'Slow Neon Frog', '777', {}, ours, team)).toBeNull()
    })

    it('needs one of our factories', () => {
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: TEAM, factoryAppId: '9999' }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: TEAM, factoryAppId: '' }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: TEAM }, team)).toBe('QWOOP')
      expect(notOfficial('QWOOP', 'Qwoop', '777', {}, ours, teamFor(TEAM, []))).toBe('QWOOP')
    })

    it('changes nothing when the team address is unset or malformed', () => {
      expect(teamFor(` ${TEAM}\n`, []).address).toBe(TEAM)
      for (const bad of [undefined, '', 'A'.repeat(58), TEAM.toLowerCase(), TEAM.slice(1), `${TEAM}A`, 'not an address']) {
        const t = teamFor(bad, [1002n])
        expect(t.address).toBeNull()
        expect(notOfficial('QWOOP', 'Qwoop', '777', {}, ours, t)).toBe('QWOOP')
        expect(notOfficial('QWOOP', 'Qwoop', '777', {}, { creator: bad ?? null, factoryAppId: '1002' }, t)).toBe('QWOOP')
      }
    })

    it('gives way to the ASA id once it is set: then only that asset is official', () => {
      const official = { QWOOP: '123' }
      expect(notOfficial('QWOOP', 'Qwoop', '123', official, ours, team)).toBeNull()
      expect(notOfficial('QWOOP', 'Qwoop', '123', official, { creator: OTHER, factoryAppId: '9999' }, team)).toBeNull()
      expect(notOfficial('QWOOP', 'Qwoop', '124', official, ours, team)).toBe('QWOOP')
    })

    it('reaches the badge through the views: the feed and the token page carry the creator and the factory', () => {
      const l: LaunchSummary = {
        factoryAppId: '1002', launchId: '0', assetId: '777', name: 'Qwoop', ticker: 'QWOOP', url: '', creator: TEAM, status: 'window', launchedAt: 1_700_000_000, launchRound: '100', windowEndsRound: '110',
        price: '0', marketCap: '0', progressBps: 0, realAlgo: '0', tokenReserve: '0', volume: '0', volume24h: '0', volume1h: '0', change24hBps: 0,
        trades: 0, holders: 0, windowTotal: '0', windowDepositors: 0, lastTradeAt: null, creatorFees: '0', liquidityFund: '0', poolAddress: null, graduatedRound: null, spark: [],
      }
      const d: LaunchDetail = {
        launch: l,
        window: { endsRound: '110', total: '0', depositors: 0, walletCap: '0', settlement: null },
        graduation: null,
        safety: { score: 0, level: 'caution', signals: [], bundleKnown: false },
      }
      for (const v of [summaryView(l, null), detailView(d, [], [], [], [], null).view]) {
        expect(v.creator).toBe(l.creator)
        expect(v.factoryAppId).toBe(l.factoryAppId)
        expect(notOfficial(v.ticker, v.name, v.asset, {}, { creator: v.creator, factoryAppId: v.factoryAppId }, team)).toBeNull()
      }
    })
  })
})
