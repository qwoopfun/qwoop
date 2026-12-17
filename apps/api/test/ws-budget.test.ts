import { describe, expect, it } from 'vitest'
import type { QwoopDb } from '@qwoop/db'
import type { WebSocket } from 'ws'
import type { LaunchRef } from '../src/launch.js'
import { LiveHub } from '../src/ws.js'

/** A hub whose database reads are counted instead of run. */
class CountingHub extends LiveHub {
  reads = 0
  override async poll(): Promise<void> {}
  protected override async readSnapshot(_k: LaunchRef): Promise<{ launch: unknown; trades: unknown } | null> {
    this.reads++
    return null
  }
}

function fakeSocket() {
  const handlers = new Map<string, (...a: unknown[]) => void>()
  const sent: Record<string, unknown>[] = []
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    on: (ev: string, fn: (...a: unknown[]) => void) => handlers.set(ev, fn),
    send: (text: string) => sent.push(JSON.parse(text) as Record<string, unknown>),
    close: () => {},
    terminate: () => {},
    ping: () => {},
  }
  const say = async (msg: unknown) => {
    handlers.get('message')!(Buffer.from(JSON.stringify(msg)), false)
    await new Promise((r) => setTimeout(r, 0))
  }
  return { socket: socket as unknown as WebSocket, sent, say }
}

const db = {} as QwoopDb

describe('live hub: snapshot reads per IP', () => {
  it('stops sub/unsub loops over fresh launch ids from reaching the database', async () => {
    const hub = new CountingHub(db, [], 1_000, 1n, [1n])
    const a = fakeSocket()
    const b = fakeSocket()
    hub.connect(a.socket, '203.0.113.9', undefined)
    hub.connect(b.socket, '203.0.113.9', undefined)
    // stay under the per-socket message rate: 4 sockets' worth of distinct ids, spread over two sockets
    for (let i = 0; i < 9; i++) await a.say({ op: 'sub', ch: `launch:1:${1000 + i}` })
    for (let i = 0; i < 9; i++) await b.say({ op: 'sub', ch: `launch:1:${2000 + i}` })
    // the burst is 10 reads for the IP, shared by its sockets
    expect(hub.reads).toBeLessThanOrEqual(11)
    const slowed = [...a.sent, ...b.sent].filter((m) => m.error === 'slow_down')
    expect(slowed.length).toBeGreaterThan(0)
  })

  it('answers a launch of an unknown factory without a read', async () => {
    const hub = new CountingHub(db, [], 1_000, 1n, [1n])
    const a = fakeSocket()
    hub.connect(a.socket, '203.0.113.10', undefined)
    await a.say({ op: 'sub', ch: 'launch:999:1' })
    expect(hub.reads).toBe(0)
    expect(a.sent.some((m) => m.error === 'launch_not_found' && m.ch === 'launch:999:1')).toBe(true)
  })

  it('serves repeat subscriptions to the same launch from the shared cache', async () => {
    const hub = new CountingHub(db, [], 1_000, 1n, [1n])
    const a = fakeSocket()
    hub.connect(a.socket, '203.0.113.11', undefined)
    for (let i = 0; i < 4; i++) {
      await a.say({ op: 'sub', ch: 'launch:1:5' })
      await a.say({ op: 'unsub', ch: 'launch:1:5' })
    }
    expect(hub.reads).toBe(1)
  })

  it('keeps one IP\'s budget away from another', async () => {
    const hub = new CountingHub(db, [], 1_000, 1n, [1n])
    const a = fakeSocket()
    const b = fakeSocket()
    hub.connect(a.socket, '203.0.113.12', undefined)
    hub.connect(b.socket, '198.51.100.7', undefined)
    for (let i = 0; i < 9; i++) await a.say({ op: 'sub', ch: `launch:1:${3000 + i}` })
    const before = hub.reads
    await b.say({ op: 'sub', ch: 'launch:1:4000' })
    expect(hub.reads).toBe(before + 1)
  })
})
