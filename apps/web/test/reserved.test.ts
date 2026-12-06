import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import type { LaunchDetail, LaunchSummary, MarketToken } from '../lib/api'
import { detailView, summaryView } from '../lib/live'
import { isOfficialQwoop, isTeamLaunch, marketNotOfficial, notOfficial, officialFor, qwoopDepositRefused, teamFor } from '../lib/reserved'

describe('the $QWOOP id from the build', () => {
  it('is trimmed, and ignored unless it is an asset id', () => {
    expect(officialFor('mainnet', '1234567 ').QWOOP).toBe('1234567')
    expect(officialFor('mainnet', '1234567\n').QWOOP).toBe('1234567')
    expect(officialFor('mainnet', ' 1234567\r\n').QWOOP).toBe('1234567')
    expect(officialFor('mainnet', 'abc').QWOOP).toBeUndefined()
    expect(officialFor('mainnet', '12 34').QWOOP).toBeUndefined()
    expect(officialFor('mainnet', '').QWOOP).toBeUndefined()
    // so the real token, pasted with a newline, is still the official one
    expect(notOfficial('QWOOP', 'Qwoop', '1234567', officialFor('mainnet', '1234567\n'))).toBeNull()
  })
})

describe('the real $QWOOP says so, and its copies cannot take Window deposits', () => {
  const TEAM = algosdk.encodeAddress(new Uint8Array(32).fill(7))
  const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(8))
  const team = teamFor(TEAM, [1001n])
  const ours = { creator: TEAM, factoryAppId: '1001' }
  const theirs = { creator: OTHER, factoryAppId: '1001' }

  it('"Official $QWOOP": the team launch before the id is set, only that asset after', () => {
    expect(isOfficialQwoop('QWOOP', 'Qwoop', '777', {}, ours, team)).toBe(true)
    expect(isOfficialQwoop('QWOOP', 'Qwoop', '777', {}, theirs, team)).toBe(false)
    expect(isOfficialQwoop('FROG', 'Frog', '777', {}, ours, team)).toBe(false)
    expect(isOfficialQwoop('‮POOWQ', 'Qwoop', '777', {}, theirs, team)).toBe(false)
    expect(isOfficialQwoop('QWOOP', 'Qwoop', '123', { QWOOP: '123' }, theirs, team)).toBe(true)
    expect(isOfficialQwoop('QWOOP', 'Qwoop', '124', { QWOOP: '123' }, ours, team)).toBe(false)
  })

  it('marks the copies that only look like $QWOOP on screen', () => {
    for (const [ticker, name] of [['‮POOWQ', 'Frog'], ['FROG', '‮poowQ'], ['QWՕՕP', 'Frog'], ['QWØØP', 'Frog'], ['QᏔOOP', 'Frog'], ['QWOOꓑ', 'Frog'], ['QWᴏᴏP', 'Frog'], ['FROG', 'Qwoop Official'], ['FROG', 'Official QWOOP']] as const) {
      expect(notOfficial(ticker, name, '777', {}, theirs, team)).toBe('QWOOP')
    }
    expect(notOfficial('‮CDSU', 'Frog', '777', {}, theirs, team)).toBe('USDC')
    expect(notOfficial('QWOOP', 'Qwoop', '777', {}, ours, team)).toBeNull()
    expect(notOfficial('FROG', 'Slow Neon Frog', '777', {}, theirs, team)).toBeNull()
  })

  it('refuses a Window deposit into a QWOOP ticker the team did not launch, until the id is set', () => {
    expect(qwoopDepositRefused('QWOOP', 'Qwoop', theirs, {}, team)).toBe(true)
    expect(qwoopDepositRefused('QW00P', 'Frog', theirs, {}, team)).toBe(true)
    expect(qwoopDepositRefused('‮POOWQ', 'Frog', theirs, {}, team)).toBe(true)
    expect(qwoopDepositRefused('QWOOP', 'Qwoop', ours, {}, team)).toBe(false)
    expect(qwoopDepositRefused('QWOOP', 'Qwoop', { creator: TEAM, factoryAppId: '9999' }, {}, team)).toBe(true)
    // other tokens, and everything once the id is set, are left to the badge
    expect(qwoopDepositRefused('FROG', 'Frog', theirs, {}, team)).toBe(false)
    expect(qwoopDepositRefused('QWOOP', 'Qwoop', theirs, { QWOOP: '123' }, team)).toBe(false)
  })
})

describe('the /market list', () => {
  const token = (o: Partial<MarketToken>): Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'verified'> => ({ assetId: '555', unitName: 'QWOOP', name: 'Qwoop', verified: false, ...o })
  it('marks an unverified "QWOOP" (the real one has no pool before it graduates), not a verified token or an ordinary one', () => {
    expect(marketNotOfficial(token({}), {})).toBe('QWOOP')
    expect(marketNotOfficial(token({ unitName: 'QW00P' }), {})).toBe('QWOOP')
    expect(marketNotOfficial(token({ unitName: 'USDC', name: 'USD Coin', verified: true }), {})).toBeNull()
    expect(marketNotOfficial(token({ unitName: 'FROG', name: 'Frog' }), {})).toBeNull()
    // after graduation the real one, by its id
    expect(marketNotOfficial(token({}), { QWOOP: '555' })).toBeNull()
  })
})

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
