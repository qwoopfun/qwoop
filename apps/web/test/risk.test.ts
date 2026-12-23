import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assetIdOk, assetTitle, disputeLink, evidenceLink, FACT_TITLE, factLine, KIND_LABEL, methodologyHref, ordered, type RiskFact, type RiskReport, scanLabel, servedAge, units } from '../lib/risk'

// real reports, recorded from mainnet by packages/asa-risk/scripts/record-scans.ts
const scans = JSON.parse(readFileSync(new URL('../../../packages/asa-risk/test/fixtures/scans.json', import.meta.url), 'utf8')) as Record<string, { report: RiskReport }>
const rep = (id: string) => scans[id]!.report

describe('units', () => {
  it('shows base units as whole tokens without passing through a float', () => {
    expect(units('18446744073709551615', 0)).toBe('18,446,744,073,709,551,615')
    expect(units('100000000000000000', 9)).toBe('100,000,000')
    // past a thousand whole units, no fraction
    expect(units('15380860694524', 6)).toBe('15,380,860')
    expect(units('999123456', 6)).toBe('999.123456')
    expect(units('1234567', 6)).toBe('1.234567')
    expect(units('1230000', 6)).toBe('1.23')
    expect(units('1', 10)).toBe('0')
  })
  it('shows a value that cannot be an amount as it came, never as a wrong number', () => {
    expect(units('-5', 0)).toBe('-5')
    expect(units('5', -1)).toBe('5')
  })
})

const fact = (code: string, value: unknown): RiskFact => ({ code, status: 'ok', level: 'info', value, evidence: [], degraded: false })

describe('factLine, values the chain may not give', () => {
  it('a pool whose quote has no ALGO price is not "null ALGO deep"', () => {
    const line = factLine(fact('liquidity', { mainPool: { protocol: 'pact', address: 'X', quoteAssetId: '5' }, tvlMicroAlgo: null, pools: 1 }), 6)
    expect(line).toBe('Main pool on Pact, its depth not priced in ALGO.')
  })
  it('a missing creation date is said, never 1 Jan 1970', () => {
    expect(factLine(fact('age', { assetCreatedAt: null, created24h: 3 }), 0)).toBe('Creation date not read; its creator made 3 assets in the last 24 hours.')
    expect(factLine(fact('age', {}), 0)).toBe('Creation date not read.')
    expect(factLine(fact('lpLock', { bps: { timeLocked: 5000, unlocked: 5000 }, nextUnlockAt: 'soon' }), 0)).toBe('Of the pool\'s LP: 50% locked, 50% free to withdraw.')
  })
  it('the reserve says when it only points to metadata, and that a locker is in circulation', () => {
    expect(factLine(fact('reserve', { address: 'A'.repeat(58), role: 'arc19_cid_pointer', bps: 0, managerCanMove: true }), 0)).toBe('AAAAAA…AAAA is the reserve and holds 0% (it only points to the metadata, ARC-19); the manager can point the reserve elsewhere, which changes what wallets show.')
    expect(factLine(fact('reserve', { address: 'A'.repeat(58), role: 'locker', bps: 1200, managerCanMove: false }), 0)).toContain('(a locker: in circulation)')
  })
  it('names the role an application holds and why it counts as changeable', () => {
    const v = {
      accounts: [
        { role: 'clawback', signer: 'app', authAddr: null, appVerification: { appId: '42', updatable: true, deletable: false, canRekey: false } },
        { role: 'manager', signer: 'app', authAddr: null, appVerification: { appId: '43', updatable: null, deletable: false, canRekey: false } },
        { role: 'freeze', signer: 'app', authAddr: null, appVerification: { appId: '44', updatable: false, deletable: false, canRekey: false } },
        { role: 'creator', signer: 'wallet', authAddr: null },
      ],
    }
    expect(factLine({ ...fact('roleAccounts', v), level: 'attention' }, 0)).toBe(
      'The clawback is held by application 42, which can be updated; the manager is held by application 43, whose code does not show whether it can be changed. 4 role accounts checked, 3 held by an application.',
    )
  })
  it('an application that can be deleted and rekey, with a part not settled', () => {
    const v = { accounts: [{ role: 'freeze', signer: 'app', authAddr: null, appVerification: { appId: '9', updatable: null, deletable: true, canRekey: true } }] }
    expect(factLine(fact('roleAccounts', v), 0)).toBe('The freeze is held by application 9, which can be deleted and can hand its account to another key (its code does not settle the rest). 1 role account checked, 1 held by an application.')
  })
  it('lists every look-alike, not only the first', () => {
    const v = { matches: [{ assetId: '0', name: 'ALGO', unitName: 'ALGO', field: 'name' }, { assetId: '31566704', name: 'USDC', unitName: 'USDC', field: 'unitName' }] }
    expect(factLine(fact('nameCollision', v), 0)).toBe('its name looks like ALGO (asset 0); its unit looks like USDC (asset 31566704). This is a different asset: check the id.')
  })
})

describe('scanLabel', () => {
  it('drops controls, line breaks and badge marks a name could borrow from the page', () => {
    expect(scanLabel('USDC ✓ Verified')).toBe('USDC Verified')
    expect(scanLabel('Qwoop Official ✅')).toBe('Qwoop Official')
    expect(scanLabel('Safe✔️Coin')).toBe('SafeCoin')
    expect(scanLabel('a\nb\u0007c\u0085d')).toBe('a b c d')
    expect(scanLabel(null)).toBe('')
    expect(scanLabel('✅')).toBe('')
  })
})

describe('assetIdOk, servedAge, methodologyHref', () => {
  it('takes the ids the API takes: 1 to 2^64 - 1, canonical', () => {
    for (const ok of ['1', '31566704', '18446744073709551615']) expect(assetIdOk(ok), ok).toBe(true)
    for (const bad of ['0', '01', '18446744073709551616', '99999999999999999999', '', '1e5', '-1']) expect(assetIdOk(bad), bad).toBe(false)
  })
  it('says how old a served report is without "0 min"', () => {
    expect(servedAge(0)).toBe('under a second')
    expect(servedAge(25)).toBe('25 s')
    expect(servedAge(125)).toBe('2 min')
    expect(servedAge(3 * 3600 + 120)).toBe('3 h 2 min')
    expect(servedAge(undefined)).toBe('under a second')
  })
  it("links the methodology only inside the scanner's repository", () => {
    const own = 'https://github.com/qwoopfun/qwoop/blob/main/packages/asa-risk/registry/METHODOLOGY-CHANGELOG.md'
    expect(methodologyHref(own)).toBe(own)
    expect(methodologyHref('javascript:alert(1)')).toBe(own)
    expect(methodologyHref('https://github.com/qwoopfun/qwoop.evil/x')).toBe(own)
    expect(methodologyHref('https://github.com/qwoopfun/qwoop/@evil.com')).toBe('https://github.com/qwoopfun/qwoop/@evil.com')
    expect(methodologyHref(undefined)).toBe(own)
  })
})

describe('factLine', () => {
  it('has a sentence for every fact of every recorded scan, and none is empty or undefined', () => {
    for (const [id, { report }] of Object.entries(scans)) {
      for (const f of report.facts) {
        const line = factLine(f, report.facts.find((x) => x.code === 'supply')?.value?.decimals ?? 0)
        expect(line, `${id} ${f.code}`).not.toBe('')
        expect(line, `${id} ${f.code}`).not.toMatch(/undefined|NaN|null|\[object/)
      }
    }
  })
  it('says who holds a power role, and that no one does when no one does', () => {
    // USDC: a freeze address, no clawback
    const usdc = rep('31566704').facts.find((f) => f.code === 'freeze')!
    expect(factLine(usdc, 6)).toMatch(/^3ERES6…O5GE can freeze any holder's tokens\.$/)
    expect(factLine(rep('31566704').facts.find((f) => f.code === 'clawback')!, 6)).toBe('No one can take tokens back from holders.')
    const plain = rep('1138500612').facts.find((f) => f.code === 'clawback')!
    expect(factLine(plain, 9)).toBe('No one can take tokens back from holders.')
  })
  it('names the asset a look-alike copies', () => {
    const f = rep('3615624429').facts.find((x) => x.code === 'nameCollision')!
    expect(factLine(f, 6)).toContain('asset 31566704')
  })
  it('a Tinyman v1.1 pool is named as such', () => {
    const f = rep('756578163').facts.find((x) => x.code === 'liquidity')!
    expect(factLine(f, 6)).toContain('Tinyman v1.1')
  })
})

describe('evidenceLink', () => {
  it('links what can be checked on an explorer or in the registry, and nothing else', () => {
    expect(evidenceLink({ kind: 'asset', ref: '31566704' })?.href).toBe('https://explorer.perawallet.app/asset/31566704/')
    expect(evidenceLink({ kind: 'registry', ref: 'known-assets.json#31566704' })?.href).toMatch(/registry\/known-assets\.json$/)
    expect(evidenceLink({ kind: 'asset', ref: 'holders' })).toBeNull()
    expect(evidenceLink({ kind: 'account', ref: 'javascript:alert(1)' })).toBeNull()
    expect(evidenceLink({ kind: 'registry', ref: '../../secrets#x' })).toBeNull()
  })
})

describe('ordered and assetTitle', () => {
  it('puts what needs a look first and keeps the rest in order', () => {
    const o = ordered(rep('31566704').facts)
    const rank = o.map((f) => (f.status !== 'ok' ? 3 : f.level === 'attention' ? 0 : f.level === 'notice' ? 1 : 2))
    expect([...rank].sort((a, b) => a - b)).toEqual(rank)
  })
  it('falls back to the id when the chain gives no name, and strips bidi controls', () => {
    const r = rep('1138500612')
    const { asset: _gone, ...bare } = r
    expect(assetTitle(bare).name).toBe('Asset 1138500612')
    expect(assetTitle({ ...r, asset: { name: 'A‮B', unitName: 'X​Y', decimals: 0 } })).toEqual({ name: 'AB', unit: 'XY' })
  })
})

describe('disputeLink', () => {
  const r = { assetId: '31566704', evaluatedAtRound: '68070076', methodologyVersion: '0.2.0' }
  const f = { code: 'freeze', status: 'ok', level: 'attention', evidence: [], degraded: false } as unknown as Parameters<typeof disputeLink>[0]

  it('opens a prefilled issue with the asset, the fact, the round and the methodology', () => {
    const u = new URL(disputeLink(f, r)!)
    expect(u.origin + u.pathname).toBe('https://github.com/qwoopfun/qwoop/issues/new')
    expect(u.searchParams.get('title')).toBe('Risk scanner: asset 31566704, freeze')
    expect(u.searchParams.get('body')).toContain('Read at round 68070076, methodology 0.2.0')
  })

  it('refuses anything it did not check', () => {
    expect(disputeLink({ ...f, code: 'x&labels=admin' } as typeof f, r)).toBeNull()
    expect(disputeLink(f, { ...r, assetId: '1 OR 1' })).toBeNull()
    expect(disputeLink(f, { ...r, methodologyVersion: '0.2.0\nhello' })).toBeNull()
  })
})

describe('the page and the asa-risk command', () => {
  it('say the same about every recorded report', async () => {
    const pkg = await import('../../../packages/asa-risk/src/text.js')
    expect(FACT_TITLE).toEqual(pkg.FACT_TITLE)
    expect(KIND_LABEL).toEqual(pkg.KIND_LABEL)
    for (const id of Object.keys(scans)) {
      const facts = rep(id).facts
      expect(ordered(facts)).toEqual(pkg.orderedFacts(facts as never))
      for (const f of facts) for (const d of [0, 6]) expect(factLine(f, d), `${id} ${f.code}`).toBe(pkg.factLine(f as never, d))
    }
  })
})
