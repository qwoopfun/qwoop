/**
 * A disassembler for AVM programs and a static analysis that answers one question per program:
 * can an UpdateApplication (OnCompletion 4) or a DeleteApplication (5) call ever be approved?
 *
 * - `false` only when every path of the approval program rejects that call: proven.
 * - `true` only when a path approves it with no condition we cannot resolve (anyone can update).
 * - `null` otherwise: an approving path exists behind a condition we do not model (a sender check,
 *   an argument, state), or the analysis gave up. The UI treats `null` with caution, like `true`.
 *
 * The analysis is path-sensitive on the value of OnCompletion only. It runs the program abstractly:
 * constants, `txn OnCompletion`, `txn ApplicationID` (never 0 on an update or a delete) and the
 * conditions built from them are tracked; everything else is unknown. A guard counts only if it
 * dominates every approving path: a `bnz approve_all` on the sender placed before the guard leaves
 * an approving path behind an unknown condition, so the answer is `null`, never `false`.
 */
import { type Imm, type OpSpec, OP_SPECS, TXN_FIELDS } from './avm-opcodes.js'

export class AvmDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AvmDecodeError'
  }
}

export interface Instr {
  pc: number
  /** pc of the next instruction. */
  next: number
  op: OpSpec
  /** Decoded immediates, in order: numbers, bigints (varuints), byte arrays, or lists of them. */
  args: (number | bigint | Uint8Array | bigint[] | Uint8Array[])[]
  /** Absolute branch targets (bnz, bz, b, callsub: one; switch, match: one per entry). */
  targets: number[]
}

export interface Program {
  version: number
  instrs: Instr[]
  /** pc -> index in instrs. */
  at: Map<number, number>
  length: number
}

const byVersion = new Map<number, Map<string, OpSpec>>()
function table(version: number): Map<string, OpSpec> {
  let t = byVersion.get(version)
  if (!t) {
    t = new Map()
    for (const s of OP_SPECS) if (s.from <= version && version <= s.to) t.set(s.code.join(','), s)
    byVersion.set(version, t)
  }
  return t
}

function uvarint(p: Uint8Array, at: number): { v: bigint; size: number } {
  let v = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    const b = p[at + i]
    if (b === undefined) throw new AvmDecodeError(`varuint runs past the end at ${at}`)
    v |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) {
      if (v > (1n << 64n) - 1n) throw new AvmDecodeError(`varuint overflows uint64 at ${at}`)
      return { v, size: i + 1 }
    }
    shift += 7n
  }
  throw new AvmDecodeError(`varuint too long at ${at}`)
}

function byteAt(p: Uint8Array, at: number): number {
  const b = p[at]
  if (b === undefined) throw new AvmDecodeError(`program ends inside an instruction at ${at}`)
  return b
}

function int16(p: Uint8Array, at: number): number {
  const v = (byteAt(p, at) << 8) | byteAt(p, at + 1)
  return v >= 0x8000 ? v - 0x10000 : v
}

/** Decodes a whole program. Throws AvmDecodeError on an opcode or immediate it does not know. */
export function disassemble(program: Uint8Array): Program {
  const ver = uvarint(program, 0)
  const version = Number(ver.v)
  if (version < 1 || version > 14) throw new AvmDecodeError(`unsupported AVM version ${version}`)
  const ops = table(version)
  const instrs: Instr[] = []
  const at = new Map<number, number>()
  let pc = ver.size
  while (pc < program.length) {
    const first = byteAt(program, pc)
    let op = ops.get(String(first))
    let size = 1
    if (!op) {
      const two = program[pc + 1]
      op = two === undefined ? undefined : ops.get(`${first},${two}`)
      size = 2
    }
    if (!op) throw new AvmDecodeError(`unknown opcode 0x${first.toString(16)} at ${pc} (v${version})`)
    let cur = pc + size
    const args: Instr['args'] = []
    const targets: number[] = []
    for (const imm of op.imms as Imm[]) {
      switch (imm) {
        case 'u8':
          args.push(byteAt(program, cur))
          cur += 1
          break
        case 'i8': {
          const b = byteAt(program, cur)
          args.push(b >= 0x80 ? b - 0x100 : b)
          cur += 1
          break
        }
        case 'label16': {
          const off = int16(program, cur)
          cur += 2
          targets.push(cur + off)
          args.push(off)
          break
        }
        case 'labelv': {
          const u = uvarint(program, cur)
          // zigzag (Go binary.Varint)
          const off = Number((u.v & 1n) === 0n ? u.v >> 1n : -((u.v >> 1n) + 1n))
          cur += u.size
          // negative offsets are measured from the start of the instruction, others from its end
          targets.push(off < 0 ? pc + off : cur + off)
          args.push(off)
          break
        }
        case 'varuint': {
          const u = uvarint(program, cur)
          args.push(u.v)
          cur += u.size
          break
        }
        case 'bytes': {
          const len = uvarint(program, cur)
          cur += len.size
          const n = Number(len.v)
          if (cur + n > program.length) throw new AvmDecodeError(`bytes run past the end at ${pc}`)
          args.push(program.slice(cur, cur + n))
          cur += n
          break
        }
        case 'varuints': {
          const count = uvarint(program, cur)
          cur += count.size
          const list: bigint[] = []
          for (let i = 0n; i < count.v; i++) {
            const u = uvarint(program, cur)
            list.push(u.v)
            cur += u.size
          }
          args.push(list)
          break
        }
        case 'bytess': {
          const count = uvarint(program, cur)
          cur += count.size
          const list: Uint8Array[] = []
          for (let i = 0n; i < count.v; i++) {
            const len = uvarint(program, cur)
            cur += len.size
            const n = Number(len.v)
            if (cur + n > program.length) throw new AvmDecodeError(`bytes run past the end at ${pc}`)
            list.push(program.slice(cur, cur + n))
            cur += n
          }
          args.push(list)
          break
        }
        case 'labels': {
          // the evaluator reads the count as one byte, then int16 offsets from the end of the instruction
          const n = byteAt(program, cur)
          cur += 1
          const offs: number[] = []
          for (let i = 0; i < n; i++) {
            offs.push(int16(program, cur))
            cur += 2
          }
          for (const o of offs) targets.push(cur + o)
          args.push(n)
          break
        }
      }
    }
    for (const t of targets) if (t < 0 || t > program.length) throw new AvmDecodeError(`branch target ${t} outside the program at ${pc}`)
    at.set(pc, instrs.length)
    instrs.push({ pc, next: cur, op, args, targets })
    pc = cur
  }
  return { version, instrs, at, length: program.length }
}

// ---------------------------------------------------------------------------------------------
// Abstract interpretation

/** OnCompletion values an approval program can see (3, ClearState, runs the clear program). */
const OC_ALL = [0, 1, 2, 4, 5] as const
type OcSet = number // bitmask over OC values
const mask = (xs: readonly number[]): OcSet => xs.reduce((m, x) => m | (1 << x), 0)
const ALL: OcSet = mask(OC_ALL)

type V =
  | { k: 'int'; v: bigint }
  | { k: 'bytes'; v: string }
  | { k: 'oc' }
  | { k: 'appid' }
  /** A truth value known only through OC: true implies OC in t, false implies OC in f. */
  | { k: 'cond'; t: OcSet; f: OcSet }
  | { k: 'top' }

const TOP: V = { k: 'top' }
const int = (v: bigint): V => ({ k: 'int', v })
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** The truth of a value as a pair of OC sets: where it can be true, where it can be false. */
function truth(v: V): { t: OcSet; f: OcSet } {
  switch (v.k) {
    case 'int':
      return v.v !== 0n ? { t: ALL, f: 0 } : { t: 0, f: ALL }
    case 'appid':
      return { t: ALL, f: 0 } // never 0 on an update or a delete
    case 'oc':
      return { t: ALL & ~mask([0]), f: mask([0]) }
    case 'cond':
      return { t: v.t, f: v.f }
    case 'bytes':
    case 'top':
      return { t: ALL, f: ALL }
  }
}

function compare(name: string, a: V, b: V): V {
  if (a.k === 'int' && b.k === 'int') {
    const r = name === '==' ? a.v === b.v : name === '!=' ? a.v !== b.v : name === '<' ? a.v < b.v : name === '<=' ? a.v <= b.v : name === '>' ? a.v > b.v : a.v >= b.v
    return int(r ? 1n : 0n)
  }
  if (a.k === 'bytes' && b.k === 'bytes' && (name === '==' || name === '!=')) return int((a.v === b.v) === (name === '==') ? 1n : 0n)
  // the application id is never 0 on an update or a delete
  if ((a.k === 'appid' && b.k === 'int' && b.v === 0n) || (b.k === 'appid' && a.k === 'int' && a.v === 0n)) {
    if (name === '==') return int(0n)
    if (name === '!=') return int(1n)
  }
  const oc = a.k === 'oc' && b.k === 'int' ? { k: b.v, flip: false } : b.k === 'oc' && a.k === 'int' ? { k: a.v, flip: true } : null
  if (oc) {
    const rel = (x: bigint) => {
      const [l, r] = oc.flip ? [oc.k, x] : [x, oc.k]
      return name === '==' ? l === r : name === '!=' ? l !== r : name === '<' ? l < r : name === '<=' ? l <= r : name === '>' ? l > r : l >= r
    }
    const t = mask(OC_ALL.filter((x) => rel(BigInt(x))))
    return { k: 'cond', t, f: ALL & ~t }
  }
  return TOP
}

function and(a: V, b: V): V {
  const x = truth(a)
  const y = truth(b)
  if (a.k === 'int' && b.k === 'int') return int(a.v !== 0n && b.v !== 0n ? 1n : 0n)
  return { k: 'cond', t: x.t & y.t, f: x.f | y.f }
}
function or(a: V, b: V): V {
  const x = truth(a)
  const y = truth(b)
  if (a.k === 'int' && b.k === 'int') return int(a.v !== 0n || b.v !== 0n ? 1n : 0n)
  return { k: 'cond', t: x.t | y.t, f: x.f & y.f }
}
function not(a: V): V {
  if (a.k === 'int') return int(a.v === 0n ? 1n : 0n)
  if (a.k === 'appid') return int(0n)
  const x = truth(a)
  return { k: 'cond', t: x.f, f: x.t }
}

interface Frame {
  ret: number
  /** Stack height when `proto` ran, or -1 without proto. */
  base: number
  args: number
  rets: number
}

interface State {
  pc: number
  stack: V[]
  scratch: Map<number, V>
  frames: Frame[]
  intc: bigint[]
  bytec: string[]
  /** OC values still possible on this path. */
  oc: OcSet
  /** The path passed a condition we could not resolve. */
  conditional: boolean
}

export type Verdict = boolean | null

export interface Analysis {
  updatable: Verdict
  deletable: Verdict
  /** Why a verdict is null, when it is. */
  notes: string[]
}

const MAX_STEPS = 200_000
const MAX_STACK = 1_000

// The whole abstract state: two states that differ anywhere must never be merged, or a path is lost.
const key = (s: State) =>
  `${s.pc}|${s.oc}|${s.conditional ? 1 : 0}|${s.frames.map((f) => `${f.ret}:${f.base}:${f.args}:${f.rets}`).join(',')}|${s.stack.map(sig).join(',')}|${[...s.scratch].map(([i, v]) => `${i}=${sig(v)}`).join(',')}|${s.intc.join(',')}|${s.bytec.join(',')}`
function sig(v: V): string {
  switch (v.k) {
    case 'int':
      return `i${v.v}`
    case 'bytes':
      return `b${v.v}`
    case 'cond':
      return `c${v.t}/${v.f}`
    default:
      return v.k
  }
}

/** Can a call with this OnCompletion be approved? `true`, `false` or `null` (see the module doc). */
export function canApprove(p: Program, onCompletion: 4 | 5): { verdict: Verdict; note?: string } {
  const start: State = { pc: p.instrs[0]?.pc ?? p.length, stack: [], scratch: new Map(), frames: [], intc: [], bytec: [], oc: mask([onCompletion]), conditional: false }
  const work: State[] = [start]
  const seen = new Set<string>()
  let steps = 0
  let approvedUnconditionally = false
  let approvedConditionally = false

  const approve = (s: State, v: V) => {
    // returning bytes fails the program
    if (v.k === 'bytes') return
    const x = truth(v)
    const where = s.oc & x.t
    if (where === 0) return
    const exact = v.k !== 'top' && (x.t & x.f & s.oc) === 0
    if (!s.conditional && exact) approvedUnconditionally = true
    else approvedConditionally = true
  }

  while (work.length > 0) {
    const s = work.pop()!
    for (;;) {
      if (++steps > MAX_STEPS) return { verdict: null, note: 'analysis budget exceeded' }
      if (s.pc === p.length) {
        // falling off the end: the program approves if the one value left is non-zero
        // The AVM needs exactly one value left. Another height here means our stack model and the
        // program disagree, so the path is counted as approvable behind a condition, never dropped.
        const top = s.stack.at(-1)
        if (top && s.stack.length === 1) approve(s, top)
        else if (top && top.k !== 'bytes' && (truth(top).t & s.oc) !== 0) {
          s.conditional = true
          approve(s, top)
        }
        break
      }
      const idx = p.at.get(s.pc)
      if (idx === undefined) return { verdict: null, note: `jump into the middle of an instruction at ${s.pc}` }
      const k = key(s)
      if (seen.has(k)) break
      seen.add(k)
      const ins = p.instrs[idx]!
      const r = step(p, s, ins, work, approve)
      if (r === 'end') break
      if (typeof r === 'string') return { verdict: null, note: r }
      if (s.stack.length > MAX_STACK) return { verdict: null, note: 'abstract stack too deep' }
    }
  }
  if (approvedUnconditionally) return { verdict: true }
  if (approvedConditionally) return { verdict: null, note: 'approvable behind a condition the analysis does not resolve (a sender, an argument or state)' }
  return { verdict: false }
}

function pop(s: State): V {
  const v = s.stack.pop()
  if (!v) throw new AvmDecodeError(`abstract stack underflow at ${s.pc}`)
  return v
}

function fork(s: State, pc: number, oc: OcSet, conditional: boolean): State {
  return { pc, stack: [...s.stack], scratch: new Map(s.scratch), frames: s.frames.map((f) => ({ ...f })), intc: s.intc, bytec: s.bytec, oc, conditional: s.conditional || conditional }
}

/** Runs one instruction. Returns undefined to continue, 'end' when this path is done, or a note to give up. */
function step(p: Program, s: State, ins: Instr, work: State[], approve: (s: State, v: V) => void): undefined | 'end' | string {
  const name = ins.op.name
  const next = ins.next
  try {
    switch (name) {
      case 'err':
        return 'end'
      case 'return':
        approve(s, pop(s))
        return 'end'
      case 'assert': {
        const x = truth(pop(s))
        const oc = s.oc & x.t
        if (oc === 0) return 'end'
        s.conditional ||= (x.t & x.f & s.oc) !== 0
        s.oc = oc
        s.pc = next
        return
      }
      case 'bnz':
      case 'bz': {
        const x = truth(pop(s))
        const target = ins.targets[0]!
        if (target === next) {
          // both ways lead to the same place: the condition decides nothing
          s.pc = next
          return
        }
        const [jump, fall] = name === 'bnz' ? [x.t, x.f] : [x.f, x.t]
        const unsure = (x.t & x.f & s.oc) !== 0
        const j = s.oc & jump
        const f = s.oc & fall
        if (j !== 0) work.push(fork(s, target, j, unsure))
        if (f === 0) return 'end'
        s.oc = f
        s.conditional ||= unsure
        s.pc = next
        return
      }
      case 'b':
        s.pc = ins.targets[0]!
        return
      case 'callsub':
        s.frames.push({ ret: next, base: -1, args: 0, rets: 0 })
        s.pc = ins.targets[0]!
        return
      case 'proto': {
        const f = s.frames.at(-1)
        if (!f) return 'proto outside a subroutine'
        f.args = ins.args[0] as number
        f.rets = ins.args[1] as number
        f.base = s.stack.length
        s.pc = next
        return
      }
      case 'retsub': {
        const f = s.frames.pop()
        if (!f) return 'retsub without callsub'
        if (f.base >= 0) {
          const rets = s.stack.slice(s.stack.length - f.rets)
          s.stack = [...s.stack.slice(0, f.base - f.args), ...rets]
        }
        s.pc = f.ret
        return
      }
      case 'frame_dig': {
        const f = s.frames.at(-1)
        if (!f || f.base < 0) return 'frame_dig without proto'
        const v = s.stack[f.base + (ins.args[0] as number)]
        if (!v) return 'frame_dig out of range'
        s.stack.push(v)
        s.pc = next
        return
      }
      case 'frame_bury': {
        const f = s.frames.at(-1)
        if (!f || f.base < 0) return 'frame_bury without proto'
        const v = pop(s)
        const i = f.base + (ins.args[0] as number)
        if (i < 0 || i >= s.stack.length) return 'frame_bury out of range'
        s.stack[i] = v
        s.pc = next
        return
      }
      case 'switch': {
        const v = pop(s)
        const n = ins.targets.length
        if (v.k === 'int') {
          s.pc = v.v < BigInt(n) ? ins.targets[Number(v.v)]! : next
          return
        }
        if (v.k === 'oc') {
          ins.targets.forEach((t, i) => {
            const oc = s.oc & mask([i])
            if (oc !== 0) work.push(fork(s, t, oc, false))
          })
          const rest = s.oc & mask(OC_ALL.filter((x) => x >= n))
          if (rest === 0) return 'end'
          s.oc = rest
          s.pc = next
          return
        }
        for (const t of ins.targets) work.push(fork(s, t, s.oc, true))
        s.conditional = true
        s.pc = next
        return
      }
      case 'match': {
        const n = ins.targets.length
        const v = pop(s)
        const list: V[] = []
        for (let i = 0; i < n; i++) list.unshift(pop(s))
        if (v.k === 'oc' && list.every((x) => x.k === 'int')) {
          let left = s.oc
          list.forEach((x, i) => {
            const m = x.k === 'int' && x.v <= 5n ? mask([Number(x.v)]) & left : 0
            if (m !== 0) work.push(fork(s, ins.targets[i]!, m, false))
            left &= ~m
          })
          if (left === 0) return 'end'
          s.oc = left
          s.pc = next
          return
        }
        if ((v.k === 'int' || v.k === 'bytes') && list.every((x) => x.k === v.k)) {
          const i = list.findIndex((x) => sig(x) === sig(v))
          s.pc = i >= 0 ? ins.targets[i]! : next
          return
        }
        for (const t of ins.targets) work.push(fork(s, t, s.oc, true))
        s.conditional = true
        s.pc = next
        return
      }
      case 'intcblock':
        s.intc = ins.args[0] as bigint[]
        break
      case 'bytecblock':
        s.bytec = (ins.args[0] as Uint8Array[]).map(hex)
        break
      case 'intc':
      case 'intc_0':
      case 'intc_1':
      case 'intc_2':
      case 'intc_3': {
        const i = name === 'intc' ? (ins.args[0] as number) : Number(name.slice(-1))
        const v = s.intc[i]
        s.stack.push(v === undefined ? TOP : int(v))
        break
      }
      case 'bytec':
      case 'bytec_0':
      case 'bytec_1':
      case 'bytec_2':
      case 'bytec_3': {
        const i = name === 'bytec' ? (ins.args[0] as number) : Number(name.slice(-1))
        const v = s.bytec[i]
        s.stack.push(v === undefined ? TOP : { k: 'bytes', v })
        break
      }
      case 'pushint':
        s.stack.push(int(ins.args[0] as bigint))
        break
      case 'pushints':
        for (const v of ins.args[0] as bigint[]) s.stack.push(int(v))
        break
      case 'pushbytes':
        s.stack.push({ k: 'bytes', v: hex(ins.args[0] as Uint8Array) })
        break
      case 'pushbytess':
        for (const v of ins.args[0] as Uint8Array[]) s.stack.push({ k: 'bytes', v: hex(v) })
        break
      case 'txn': {
        const field = TXN_FIELDS[ins.args[0] as number]
        s.stack.push(field === 'OnCompletion' ? { k: 'oc' } : field === 'ApplicationID' ? { k: 'appid' } : TOP)
        break
      }
      case 'global':
        // CurrentApplicationID (index 8): never 0 on an update or a delete
        s.stack.push((ins.args[0] as number) === 8 ? { k: 'appid' } : TOP)
        break
      case '==':
      case '!=':
      case '<':
      case '<=':
      case '>':
      case '>=': {
        const b = pop(s)
        const a = pop(s)
        s.stack.push(compare(name, a, b))
        break
      }
      case '&&': {
        const b = pop(s)
        s.stack.push(and(pop(s), b))
        break
      }
      case '||': {
        const b = pop(s)
        s.stack.push(or(pop(s), b))
        break
      }
      case '!':
        s.stack.push(not(pop(s)))
        break
      case 'pop':
        pop(s)
        break
      case 'popn':
        for (let i = 0; i < (ins.args[0] as number); i++) pop(s)
        break
      case 'dup': {
        const v = pop(s)
        s.stack.push(v, v)
        break
      }
      case 'dup2': {
        const b = pop(s)
        const a = pop(s)
        s.stack.push(a, b, a, b)
        break
      }
      case 'dupn': {
        const v = pop(s)
        s.stack.push(v)
        for (let i = 0; i < (ins.args[0] as number); i++) s.stack.push(v)
        break
      }
      case 'swap': {
        const b = pop(s)
        const a = pop(s)
        s.stack.push(b, a)
        break
      }
      case 'dig': {
        const v = s.stack[s.stack.length - 1 - (ins.args[0] as number)]
        if (!v) return 'dig out of range'
        s.stack.push(v)
        break
      }
      case 'bury': {
        const v = pop(s)
        const i = s.stack.length - (ins.args[0] as number)
        if (i < 0 || i >= s.stack.length) return 'bury out of range'
        s.stack[i] = v
        break
      }
      case 'cover': {
        const n = ins.args[0] as number
        const v = pop(s)
        s.stack.splice(s.stack.length - n, 0, v)
        break
      }
      case 'uncover': {
        const n = ins.args[0] as number
        const [v] = s.stack.splice(s.stack.length - 1 - n, 1)
        if (!v) return 'uncover out of range'
        s.stack.push(v)
        break
      }
      case 'select': {
        const c = pop(s)
        const b = pop(s)
        const a = pop(s)
        s.stack.push(c.k === 'int' ? (c.v !== 0n ? b : a) : sig(a) === sig(b) ? a : TOP)
        break
      }
      case 'store':
        s.scratch.set(ins.args[0] as number, pop(s))
        break
      case 'load':
        // slots start at 0; after a `stores` to an unknown slot, any slot not written since is unknown
        s.stack.push(s.scratch.get(ins.args[0] as number) ?? (s.scratch.has(-1) ? TOP : int(0n)))
        break
      case 'stores':
        pop(s)
        pop(s)
        s.scratch.clear()
        // every slot is unknown now: mark them all as top by clearing to a sentinel
        s.scratch.set(-1, TOP)
        break
      case 'loads':
        pop(s)
        s.stack.push(TOP)
        break
      default: {
        for (let i = 0; i < ins.op.pops; i++) pop(s)
        for (let i = 0; i < ins.op.pushes; i++) s.stack.push(TOP)
      }
    }
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  s.pc = next
  return
}

/**
 * Can this program rekey its application's account? Only an inner transaction with RekeyTo set can,
 * and `itxn_field` takes the field as an immediate, so reading the code settles it: `true` when an
 * `itxn_field RekeyTo` is there (reachable or not), `false` when none is, `null` when it does not decode.
 */
export function setsRekeyTo(program: Uint8Array): Verdict {
  const rekeyTo = TXN_FIELDS.indexOf('RekeyTo')
  try {
    return disassemble(program).instrs.some((i) => i.op.name === 'itxn_field' && i.args[0] === rekeyTo)
  } catch {
    return null
  }
}

/** Both verdicts for an approval program. A program that cannot be decoded gives null twice, with the reason. */
export function analyseApproval(approval: Uint8Array): Analysis {
  let p: Program
  try {
    p = disassemble(approval)
  } catch (e) {
    const note = e instanceof Error ? e.message : String(e)
    return { updatable: null, deletable: null, notes: [note] }
  }
  const u = canApprove(p, 4)
  const d = canApprove(p, 5)
  const notes = [u.note && `update: ${u.note}`, d.note && `delete: ${d.note}`].filter((x): x is string => Boolean(x))
  return { updatable: u.verdict, deletable: d.verdict, notes }
}
