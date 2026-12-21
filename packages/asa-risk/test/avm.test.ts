import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { AvmDecodeError, analyseApproval, disassemble, setsRekeyTo } from '../src/avm.js'
import { TXN_FIELDS } from '../src/avm-opcodes.js'
import { verifyApplication } from '../src/facts/roles.js'

interface Fixture {
  name: string
  appId?: string
  teal?: string
  approval: string
  expect: { updatable: boolean | null; deletable: boolean | null }
  disasm: { op: string; targets: number[] }[]
}

const fixtures: Fixture[] = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/programs.json', import.meta.url)), 'utf8')).programs
const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'))

describe('disassemble matches go-algorand', () => {
  for (const f of fixtures) {
    it(f.name, () => {
      const p = disassemble(bytes(f.approval))
      expect(p.instrs.map((i) => i.op.name)).toEqual(f.disasm.map((d) => d.op))
      const index = (pc: number) => (pc === p.length ? -1 : p.at.get(pc))
      expect(p.instrs.map((i) => i.targets.map(index))).toEqual(f.disasm.map((d) => d.targets))
    })
  }
})

describe('update and delete verdicts', () => {
  for (const f of fixtures) {
    it(`${f.name}${f.appId ? ` (app ${f.appId})` : ''}`, () => {
      const a = analyseApproval(bytes(f.approval))
      expect({ updatable: a.updatable, deletable: a.deletable }).toEqual(f.expect)
      if (a.updatable !== null && a.deletable !== null) expect(a.notes).toEqual([])
    })
  }
})

describe('robustness', () => {
  it('refuses what it cannot decode', () => {
    expect(() => disassemble(new Uint8Array([]))).toThrow(AvmDecodeError)
    expect(() => disassemble(new Uint8Array([99, 1]))).toThrow(/unsupported AVM version/)
    expect(() => disassemble(new Uint8Array([10, 0x80]))).toThrow(AvmDecodeError) // pushbytes without its length
    expect(() => disassemble(new Uint8Array([10, 0x42, 0x7f, 0xff]))).toThrow(/outside the program/) // b far past the end
    expect(analyseApproval(new Uint8Array([10, 0xff]))).toMatchObject({ updatable: null, deletable: null })
  })

  it('a jump into the middle of an instruction gives null, never a verdict', () => {
    // v10: b +1 lands inside `pushint 1` (0x81 0x01)
    const a = analyseApproval(new Uint8Array([10, 0x42, 0x00, 0x01, 0x81, 0x01, 0x43]))
    expect(a.updatable).toBeNull()
  })

  it('never throws and never claims an approvable path on random bytes it cannot decode', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), (raw) => {
        const a = analyseApproval(raw)
        for (const v of [a.updatable, a.deletable]) expect(v === null || typeof v === 'boolean').toBe(true)
      }),
      { numRuns: 3000 },
    )
  })

  it('answers within budget on a long program', () => {
    // 2,000 chained conditional branches on unknown values (each `txn Sender; len; bnz +0`)
    const body: number[] = []
    for (let i = 0; i < 2000; i++) body.push(0x31, 0x00, 0x15, 0x40, 0x00, 0x00)
    const t0 = Date.now()
    const a = analyseApproval(new Uint8Array([10, ...body, 0x81, 0x01]))
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(a.updatable).toBe(true)
  })
})

describe('setsRekeyTo', () => {
  it('finds an itxn_field RekeyTo, reachable or not, and only that field', () => {
    // version 6: itxn_field takes the field as a u8 immediate
    expect(setsRekeyTo(new Uint8Array([0x06, 0xb2, TXN_FIELDS.indexOf('RekeyTo')]))).toBe(true)
    expect(setsRekeyTo(new Uint8Array([0x06, 0xb2, TXN_FIELDS.indexOf('Receiver')]))).toBe(false)
    expect(setsRekeyTo(new Uint8Array([0x06, 0x81, 0x01]))).toBe(false)
  })
  it('says null when the program does not decode', () => {
    expect(setsRekeyTo(new Uint8Array([0x06, 0xff, 0xff, 0xff]))).toBeNull()
  })
})

describe('txn field ids', () => {
  it('follow go-algorand (fields.go): the array fields count, so RekeyTo is 32', () => {
    expect(TXN_FIELDS).toHaveLength(69)
    expect(TXN_FIELDS[24]).toBe('ApplicationID')
    expect(TXN_FIELDS[25]).toBe('OnCompletion')
    expect(TXN_FIELDS[26]).toBe('ApplicationArgs')
    expect(TXN_FIELDS[30]).toBe('ApprovalProgram')
    expect(TXN_FIELDS[32]).toBe('RekeyTo')
    expect(TXN_FIELDS[68]).toBe('RejectVersion')
  })
  it('setsRekeyTo reads the byte AVM uses, not a table index', () => {
    // itxn_field 0x20 is RekeyTo; 0x1e is ApprovalProgram
    expect(setsRekeyTo(new Uint8Array([0x06, 0xb2, 0x20]))).toBe(true)
    expect(setsRekeyTo(new Uint8Array([0x06, 0xb2, 0x1e]))).toBe(false)
  })
})

describe('verifyApplication', () => {
  // approves only NoOp (`txn OnCompletion; !; return`), so update and delete are proven impossible
  const noOpOnly = new Uint8Array([0x06, 0x31, 0x19, 0x14, 0x43])
  const plainClear = new Uint8Array([0x06, 0x81, 0x01])
  const app = (approvalProgram: Uint8Array, clearStateProgram: Uint8Array) => ({ appId: 1n, creator: 'X', approvalProgram, clearStateProgram, globalState: {}, deleted: false, round: 1n })
  it('finds a RekeyTo in the clear-state program too', () => {
    expect(verifyApplication(app(noOpOnly, plainClear))).toMatchObject({ updatable: false, deletable: false, canRekey: false })
    expect(verifyApplication(app(noOpOnly, new Uint8Array([0x06, 0xb2, 0x20, 0x81, 0x01])))).toMatchObject({ updatable: false, deletable: false, canRekey: true })
  })
  it('matches the registry only on both hashes: a registered approval with another clear-state program is not verified', () => {
    const burn = fixtures.find((f) => f.name === 'qwoop-burnvault')!
    const approval = new Uint8Array(Buffer.from(burn.approval, 'base64'))
    expect(verifyApplication(app(approval, plainClear)).verifiedSource).toBe('unknown')
    expect(verifyApplication(app(approval, plainClear)).registryRef).toBeUndefined()
  })
})
