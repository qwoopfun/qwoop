import { crc32, deflateSync } from 'node:zlib'
import factorySpec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import factoryV2Spec from '@qwoop/contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.arc56.json' with { type: 'json' }
import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import type { QwoopDb } from '@qwoop/db'
import algosdk from 'algosdk'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { ImageError, ImageService, MAX_ANIMATION_PIXELS, MAX_FRAMES, MAX_STILL_PIXELS, cleanImage, decodeQueueLength } from '../src/images.js'
import { UPLOAD_MIN_BALANCE_MICRO, walletFunded } from '../src/routes/images.js'
import { CHAIN_MOVED, LAUNCH_RACED, appCallRefs, checkSignature, countOpenQuotes, curveBoxName, signedAsBuilt, explain, launchFieldProblem, minOutTooLow, sellFeeBase, sentTxid } from '../src/routes/tx.js'
import { MIN_SPENDABLE_MICRO, SIM_FEE, Sponsor } from '../src/sponsor.js'
import { MAINNET_GENESIS_HASH, sameProgram, startupChecks, withRetry } from '../src/startup.js'

/** The pre-mainnet fixes that need neither Postgres nor LocalNet. */

const someone = algosdk.generateAccount()
const payTxn = () =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: someone.addr,
    receiver: someone.addr,
    amount: 0,
    suggestedParams: { fee: 1_000, flatFee: true, firstValid: 1, lastValid: 21, genesisHash: new Uint8Array(32), genesisID: 'test', minFee: 1_000 },
  })
const pqsig = () => ({ sch: algosdk.FALCON_1024_SCHEME, slt: 0, pk: new Uint8Array(1793), sig: new Uint8Array(1230) })

describe('a launch group that races other launches', () => {
  it('names curve boxes as "c" + the launch id in 8 bytes, big-endian', () => {
    expect(Buffer.from(curveBoxName(0n)).toString('hex')).toBe('630000000000000000')
    expect(Buffer.from(curveBoxName(258n)).toString('hex')).toBe('630000000000000102')
  })

  it('counts every reference of an app call, boxes included', () => {
    const sp = { fee: 1_000, flatFee: true, firstValid: 1, lastValid: 21, genesisHash: new Uint8Array(32), genesisID: 'test', minFee: 1_000 }
    const call = algosdk.makeApplicationNoOpTxnFromObject({ sender: someone.addr, appIndex: 7, suggestedParams: sp, boxes: Array.from({ length: 8 }, (_, k) => ({ appIndex: 7, name: curveBoxName(BigInt(k)) })) })
    expect(appCallRefs(call)).toBe(8)
    expect(appCallRefs(payTxn())).toBe(0)
  })

  it('says plainly that another token launched, when algod finds no box reference for the launch id', () => {
    const failure = 'transaction ABC: logic eval error: invalid Box reference 0x630000000000000009. Details: app=1001, pc=812, opcodes=box_put'
    expect(explain(failure, new Map(), 1001n)).toBe(LAUNCH_RACED)
    expect(LAUNCH_RACED).toBe('Another token launched at the same moment. Nothing was sent; build it again.')
    expect(explain(failure, new Map(), 1001n, undefined, 'launch')).toBe(LAUNCH_RACED)
    // a buy or a claim that misses a box did not lose a launch race
    expect(explain(failure, new Map(), 1001n, undefined, 'buy')).toBe(CHAIN_MOVED)
    expect(explain(failure, new Map(), 1001n, undefined, 'claimTokens')).toBe(CHAIN_MOVED)
    // other failures keep their own message
    expect(explain('logic eval error: assert failed pc=5', new Map([[5, 'window closed']]), 1n)).toBe('window closed')
  })
})

describe('the startup checks', () => {
  const artifact = factorySpec.byteCode.approval
  const program = new Uint8Array(Buffer.from(artifact, 'base64'))
  const V1 = new Map([[10n, '1.1']])
  const algod = (apps: Map<bigint, Uint8Array>) => ({
    getApplicationByID: (id: number | bigint) => ({
      do: async () => {
        const p = apps.get(BigInt(id))
        if (p === undefined) throw Object.assign(new Error('application does not exist'), { response: { status: 404 } })
        return { params: { approvalProgram: p } }
      },
    }),
  }) as unknown as Pick<algosdk.Algodv2, 'getApplicationByID'>

  it('compares the approval program by its hash', () => {
    expect(sameProgram(program, artifact)).toBe(true)
    const other = new Uint8Array(program)
    other[other.length - 1] = other[other.length - 1]! ^ 1
    expect(sameProgram(other, artifact)).toBe(false)
  })

  it('stops on another network, on a factory running other code, and on a missing Tinyman app', async () => {
    const ok = { genesisHash: MAINNET_GENESIS_HASH, expectedGenesisHash: MAINNET_GENESIS_HASH, factoryAppIds: [10n], tinymanAppId: 20n }
    const tweaked = new Uint8Array(program)
    tweaked[3] = tweaked[3]! ^ 1
    await expect(startupChecks(algod(new Map([[10n, program], [20n, new Uint8Array([1])]])), ok)).resolves.toEqual(V1)
    // not set: any network
    await expect(startupChecks(algod(new Map([[10n, program], [20n, new Uint8Array([1])]])), { ...ok, genesisHash: 'testnet', expectedGenesisHash: undefined })).resolves.toEqual(V1)
    await expect(startupChecks(algod(new Map([[10n, program], [20n, new Uint8Array([1])]])), { ...ok, genesisHash: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=' })).rejects.toThrow(/QWOOP_GENESIS_HASH/)
    await expect(startupChecks(algod(new Map([[10n, tweaked], [20n, new Uint8Array([1])]])), ok)).rejects.toThrow("factory 10 runs other code than this build's artifacts")
    await expect(startupChecks(algod(new Map([[20n, new Uint8Array([1])]])), ok)).rejects.toThrow(/factory 10 was not found/)
    await expect(startupChecks(algod(new Map([[10n, program]])), ok)).rejects.toThrow(/Tinyman app 20 was not found/)
  })

  it("finds each factory's version from its code: 1.1 and 2 side by side, an unknown one refused even when it is not the current one", async () => {
    const v2 = new Uint8Array(Buffer.from(factoryV2Spec.byteCode.approval, 'base64'))
    const tweaked = new Uint8Array(program)
    tweaked[3] = tweaked[3]! ^ 1
    const ok = { genesisHash: MAINNET_GENESIS_HASH, expectedGenesisHash: MAINNET_GENESIS_HASH, factoryAppIds: [10n, 11n], tinymanAppId: 20n }
    await expect(startupChecks(algod(new Map([[10n, program], [11n, v2], [20n, new Uint8Array([1])]])), ok)).resolves.toEqual(new Map([[10n, '1.1'], [11n, '2']]))
    // only the 1.1 factory configured: exactly as before v2
    await expect(startupChecks(algod(new Map([[10n, program], [11n, v2], [20n, new Uint8Array([1])]])), { ...ok, factoryAppIds: [10n] })).resolves.toEqual(V1)
    // an old factory on unknown code stops the start too: its groups could not be built right
    const err = await startupChecks(algod(new Map([[10n, tweaked], [11n, v2], [20n, new Uint8Array([1])]])), ok).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/^factory 10 runs other code than this build's artifacts \(sha256 [0-9a-f]{64} on chain; known versions: 1\.1, 2\)/)
    await expect(startupChecks(algod(new Map([[10n, program], [20n, new Uint8Array([1])]])), ok)).rejects.toThrow(/factory 11 was not found/)
  })

  it('ignores spaces and a newline around QWOOP_GENESIS_HASH, and refuses one that is not 32 bytes of base64', async () => {
    const apps = new Map([[10n, program], [20n, new Uint8Array([1])]])
    const ok = { genesisHash: MAINNET_GENESIS_HASH, factoryAppIds: [10n], tinymanAppId: 20n }
    await expect(startupChecks(algod(apps), { ...ok, expectedGenesisHash: `${MAINNET_GENESIS_HASH}\n` })).resolves.toEqual(V1)
    await expect(startupChecks(algod(apps), { ...ok, expectedGenesisHash: `  ${MAINNET_GENESIS_HASH} ` })).resolves.toEqual(V1)
    await expect(startupChecks(algod(apps), { ...ok, expectedGenesisHash: 'wGHE2Pwdvd7S12BL5FaOP20E' })).rejects.toThrow('QWOOP_GENESIS_HASH "wGHE2Pwdvd7S12BL5FaOP20E" is not the base64 of a 32-byte genesis hash')
    // both values quoted, so a stray character shows
    await expect(startupChecks(algod(apps), { ...ok, genesisHash: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', expectedGenesisHash: MAINNET_GENESIS_HASH })).rejects.toThrow(
      `the node is on genesis "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=", not QWOOP_GENESIS_HASH "${MAINNET_GENESIS_HASH}": check ALGOD_SERVER`,
    )
  })

  it('retries a node error that is not a 404 (rate limit, timeout, 5xx) and calls only a 404 missing', async () => {
    const ok = { genesisHash: MAINNET_GENESIS_HASH, expectedGenesisHash: MAINNET_GENESIS_HASH, factoryAppIds: [10n], tinymanAppId: 20n }
    const waits: number[] = []
    const retry = { attempts: 5, sleep: async (ms: number) => void waits.push(ms) }
    // fails twice with a 429 / a reset connection, then answers
    let calls = 0
    const flaky = {
      getApplicationByID: (id: number | bigint) => ({
        do: async () => {
          calls++
          if (calls === 1) throw Object.assign(new Error('Too Many Requests'), { response: { status: 429 } })
          if (calls === 2) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
          return { params: { approvalProgram: BigInt(id) === 10n ? program : new Uint8Array([1]) } }
        },
      }),
    } as unknown as Pick<algosdk.Algodv2, 'getApplicationByID'>
    await expect(startupChecks(flaky, { ...ok, retry })).resolves.toEqual(V1)
    expect(calls).toBe(4)
    expect(waits).toEqual([1_000, 2_000])

    // a node that keeps failing: the reason is the node, not a missing factory
    let down = 0
    const broken = {
      getApplicationByID: () => ({
        do: async () => {
          down++
          throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } })
        },
      }),
    } as unknown as Pick<algosdk.Algodv2, 'getApplicationByID'>
    const err = await startupChecks(broken, { ...ok, retry }).catch((e: Error) => e)
    expect((err as Error).message).toBe('factory 10 could not be read from the node (ALGOD_SERVER): Service Unavailable')
    expect(down).toBe(5)

    // a 404 is not retried
    let asked = 0
    const missing = {
      getApplicationByID: () => ({
        do: async () => {
          asked++
          throw Object.assign(new Error('application does not exist'), { response: { status: 404 } })
        },
      }),
    } as unknown as Pick<algosdk.Algodv2, 'getApplicationByID'>
    await expect(startupChecks(missing, { ...ok, retry })).rejects.toThrow('factory 10 was not found on this node: application does not exist')
    expect(asked).toBe(1)
  })

  it('backs off 1, 2, 4, 8, 8 seconds and throws the last error', async () => {
    const waits: number[] = []
    let n = 0
    await expect(
      withRetry(
        async () => {
          n++
          throw new Error(`timeout ${n}`)
        },
        { attempts: 6, sleep: async (ms) => void waits.push(ms) },
      ),
    ).rejects.toThrow('timeout 6')
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 8_000])
  })
})

describe('a sponsor with little left', () => {
  function fakeSponsor(balances: { amount: bigint; minBalance: bigint }[] | Error, fee = 0n) {
    let calls = 0
    let clock = 0
    const algorand = {
      client: {
        algod: {
          accountInformation: () => ({
            do: async () => {
              const i = calls++
              if (balances instanceof Error) throw balances
              return balances[Math.min(i, balances.length - 1)]!
            },
          }),
        },
      },
    } as unknown as AlgorandClient
    // the day's ledger row: what status() reads besides the balance
    const chain: Record<string, unknown> = {}
    for (const m of ['selectFrom', 'select', 'where']) chain[m] = () => chain
    chain.executeTakeFirst = async () => ({ fee_micro: fee })
    const s = new Sponsor(chain as unknown as QwoopDb, algorand, { addr: someone.addr, sign: () => new Uint8Array() }, {}, () => clock)
    return { s, calls: () => calls, advance: (ms: number) => void (clock += ms) }
  }

  it('can spend its balance above the minimum balance, read from the node once for many requests', async () => {
    const f = fakeSponsor([{ amount: 10_100_000n, minBalance: 100_000n }, { amount: 100_000n + MIN_SPENDABLE_MICRO - 1n, minBalance: 100_000n }])
    const all = await Promise.all([f.s.spendable(), f.s.spendable(), f.s.spendable()])
    expect(all).toEqual([10_000_000n, 10_000_000n, 10_000_000n])
    f.advance(10_000)
    expect(await f.s.spendable()).toBe(10_000_000n)
    expect(f.calls()).toBe(1)
    // past the cache, the next read: just under what a simulation needs
    f.advance(15_000)
    expect(await f.s.spendable()).toBe(MIN_SPENDABLE_MICRO - 1n)
    expect(f.calls()).toBe(2)
    expect(MIN_SPENDABLE_MICRO).toBe(SIM_FEE + 20_000n)
  })

  it('reports itself off once drained, though the day budget is not spent, and spends nothing when the node does not answer', async () => {
    const drained = fakeSponsor([{ amount: 150_000n, minBalance: 100_000n }])
    expect(await drained.s.status()).toMatchObject({ enabled: false, balanceMicro: 150_000n, spentTodayMicro: 0n })
    const full = fakeSponsor([{ amount: 5_000_000n, minBalance: 100_000n }])
    expect(await full.s.status()).toMatchObject({ enabled: true, balanceMicro: 5_000_000n })
    const down = fakeSponsor(new Error('node down'))
    expect(await down.s.spendable()).toBe(0n)
    expect(await down.s.status()).toMatchObject({ enabled: false, balanceMicro: null })
  })
})

describe('the open-quote caps', () => {
  it('counts a sender only within the IP asking: quotes for X from IP A do not block X from IP B', () => {
    const X = 'X'.repeat(58)
    const A = Buffer.alloc(32, 1)
    const B = Buffer.alloc(32, 2)
    const now = 1_000_000
    const quotes = new Map<string, { address: string; ipHash: Buffer; expiresAt: number }>()
    for (let i = 0; i < 5; i++) quotes.set(`a${i}`, { address: X, ipHash: A, expiresAt: now + 60_000 })
    quotes.set('old', { address: X, ipHash: B, expiresAt: now - 1 })
    expect(countOpenQuotes(quotes, X, A, now)).toEqual({ fromIp: 5, fromSender: 5 })
    expect(countOpenQuotes(quotes, X, B, now)).toEqual({ fromIp: 0, fromSender: 0 })
    // an expired quote is dropped on the way
    expect(quotes.has('old')).toBe(false)
    expect(countOpenQuotes(quotes, 'Y'.repeat(58), A, now)).toEqual({ fromIp: 5, fromSender: 0 })
  })
})

describe('the signatures at submit', () => {
  const sponsored = { falcon: true, carrierIdx: 3 }
  const plain = { falcon: false, carrierIdx: 3 }

  it('takes a Falcon pqsig, native or in a logicsig, and gives the surcharge only to it', () => {
    const txn = payTxn()
    expect(checkSignature(new algosdk.SignedTransaction({ txn, pqsig: pqsig() }), sponsored)).toBeNull()
    const lsigPq = new algosdk.LogicSig(new Uint8Array([0x0a, 0x81, 0x01]))
    lsigPq.pqsig = pqsig()
    expect(checkSignature(new algosdk.SignedTransaction({ txn, lsig: lsigPq }), sponsored)).toBeNull()
    // a pqsig survives the msgpack round trip /submit decodes
    const back = algosdk.decodeSignedTransaction(algosdk.encodeMsgpack(new algosdk.SignedTransaction({ txn, pqsig: pqsig() })))
    expect(checkSignature(back, sponsored)).toBeNull()
  })

  it('asks for a rebuild when a Falcon account signs a quote built without the surcharge', () => {
    expect(checkSignature(new algosdk.SignedTransaction({ txn: payTxn(), pqsig: pqsig() }), plain)).toEqual({ status: 409, error: 'falcon_rebuild', message: 'This account is a Falcon account. Build it again.' })
  })

  it('refuses the surcharge to a plain key and to a logicsig without pqsig, and a missing signature', () => {
    const txn = payTxn()
    expect(checkSignature(new algosdk.SignedTransaction({ txn, sig: new Uint8Array(64) }), sponsored)).toMatchObject({ status: 400, error: 'not_falcon' })
    const lsig = new algosdk.LogicSig(new Uint8Array([0x0a, 0x81, 0x01]))
    expect(checkSignature(new algosdk.SignedTransaction({ txn, lsig }), sponsored)).toMatchObject({ status: 400, error: 'not_falcon' })
    expect(checkSignature(new algosdk.SignedTransaction({ txn }), sponsored)).toEqual({ status: 400, error: 'signature_missing' })
    // without a sponsor nobody else pays the surcharge: a plain key may overpay its own fee
    expect(checkSignature(new algosdk.SignedTransaction({ txn, sig: new Uint8Array(64) }), { falcon: true, carrierIdx: null })).toBeNull()
    expect(checkSignature(new algosdk.SignedTransaction({ txn, sig: new Uint8Array(64) }), plain)).toBeNull()
  })
})

describe("a pool sell's Terminal fee", () => {
  it('is taken on the simulated ALGO out, whatever the slippage (API review 17 Dec #2)', () => {
    const out = 1_000_000_000n
    // 1% slippage, and 50%: the same fee, 1% of the output (it was 0.5% at 50%: the fee was on minOut)
    expect((sellFeeBase(990_000_000n, out) * 100n) / 10_000n).toBe(10_000_000n)
    expect((sellFeeBase(500_000_000n, out) * 100n) / 10_000n).toBe(10_000_000n)
    expect(sellFeeBase(1n, out)).toBe(out)
    // a $QWOOP holder's 0.8% on the output too
    expect((sellFeeBase(500_000_000n, out) * 80n) / 10_000n).toBe(8_000_000n)
    // the first pass, before the output is known
    expect(sellFeeBase(0n, null)).toBe(0n)
  })

  it('refuses a minOut more than 50% under the expected output', () => {
    const out = 1_000_000_000n
    expect(minOutTooLow(1n, out)).toBe(true)
    expect(minOutTooLow(499_999_999n, out)).toBe(true)
    expect(minOutTooLow(500_000_000n, out)).toBe(false)
    expect(minOutTooLow(undefined, out)).toBe(false)
  })
})

describe('the launch fields', () => {
  it('limits the name in UTF-8 bytes, with a message the creator understands', () => {
    const ascii = 'A'.repeat(32)
    expect(launchFieldProblem({ name: ascii, unitName: 'FROG', url: 'ipfs://bafy' })).toBeNull()
    const accented = 'Ș'.repeat(32) // 32 characters, 64 bytes
    expect(accented.length).toBe(32)
    expect(launchFieldProblem({ name: accented, unitName: 'FROG', url: 'ipfs://bafy' })).toMatch(/at most 32 bytes, and it has 64/)
    expect(launchFieldProblem({ name: 'Frog', unitName: 'FROG', url: `ipfs://${'b'.repeat(90)}` })).toMatch(/at most 96 bytes/)
  })

  it('refuses hidden characters that make a name show as another (a bidi override shows "‮poowQ" as Qwoop)', () => {
    expect(launchFieldProblem({ name: '‮poowq', unitName: 'QWOOP2', url: 'ipfs://bafy' })).toMatch(/hidden characters/)
    expect(launchFieldProblem({ name: 'Qw​oop', unitName: 'QW', url: 'ipfs://bafy' })).toMatch(/hidden characters/)
    expect(launchFieldProblem({ name: 'Frog', unitName: 'FROG', url: 'ipfs://ba‮fy' })).toMatch(/image link has hidden characters/)
  })

  it('keeps emoji built with joiners and flag tags (the official-name check still sees through them)', () => {
    expect(launchFieldProblem({ name: 'Astro \u{1F468}‍\u{1F680}', unitName: 'ASTRO', url: 'ipfs://bafy' })).toBeNull()
    expect(launchFieldProblem({ name: 'Qwoop\u{E0071}', unitName: 'QW', url: 'ipfs://bafy' })).toMatch(/hidden characters/)
    expect(launchFieldProblem({ name: 'Qw​oop', unitName: 'QW', url: 'ipfs://bafy' })).toMatch(/hidden characters/)
  })
})

describe('image uploads', () => {
  it('needs a wallet holding at least 1 ALGO', async () => {
    const algod = (amount: bigint | 'missing') =>
      ({
        accountInformation: () => ({
          do: async () => {
            if (amount === 'missing') throw Object.assign(new Error('no account'), { response: { status: 404 } })
            return { amount }
          },
        }),
      }) as unknown as Pick<algosdk.Algodv2, 'accountInformation'>
    expect(await walletFunded(algod('missing'), someone.addr.toString())).toBe(false)
    expect(await walletFunded(algod(0n), someone.addr.toString())).toBe(false)
    expect(await walletFunded(algod(UPLOAD_MIN_BALANCE_MICRO - 1n), someone.addr.toString())).toBe(false)
    expect(await walletFunded(algod(UPLOAD_MIN_BALANCE_MICRO), someone.addr.toString())).toBe(true)
  })

  it('pins a fresh encoding without the EXIF (GPS) of the file sent', async () => {
    const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 30 } } })
      .jpeg()
      .withExif({ IFD0: { Make: 'PhoneMaker', Model: 'Phone 1' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '44/1 25/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '26/1 6/1 0/1' } })
      .toBuffer()
    expect((await sharp(jpeg).metadata()).exif).toBeDefined()
    expect(Buffer.from(jpeg).includes(Buffer.from('PhoneMaker'))).toBe(true)

    let pinned: Blob | null = null
    const fetchFn: typeof fetch = async (_input, init) => {
      pinned = (init?.body as FormData).get('file') as Blob
      return new Response(JSON.stringify({ data: { cid: `bafkrei${'u'.repeat(52)}` } }), { status: 200 })
    }
    const kept: unknown[] = []
    const db = { insertInto: () => ({ values: (v: unknown) => ({ onConflict: () => ({ execute: async () => void kept.push(v) }) }) }) } as unknown as QwoopDb
    const images = new ImageService(db, { pinataJwt: 'test-jwt', fetchFn })
    expect(await images.upload(jpeg, someone.addr.toString())).toEqual({ cid: `bafkrei${'u'.repeat(52)}` })
    expect(pinned).not.toBeNull()
    const bytes = Buffer.from(await pinned!.arrayBuffer())
    const meta = await sharp(bytes).metadata()
    expect([meta.format, meta.width, meta.height, meta.exif]).toEqual(['jpeg', 64, 48, undefined])
    expect(bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(kept).toHaveLength(1)
  })

  it('keeps every frame of an animated GIF', async () => {
    const frame = (r: number) => sharp({ create: { width: 8, height: 8, channels: 3, background: { r, g: 0, b: 0 } } }).raw().toBuffer()
    const raw = Buffer.concat([await frame(255), await frame(0)])
    const gif = await sharp(raw, { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } }).gif().toBuffer()
    expect((await sharp(gif, { animated: true }).metadata()).pages).toBe(2)
    const clean = await cleanImage(gif, 'gif')
    expect((await sharp(clean, { animated: true }).metadata()).pages).toBe(2)
  })

  const animation = async (side: number, frames: number) => {
    const raw = Buffer.alloc(side * side * frames)
    for (let k = 0; k < frames; k++) raw.fill((k * 37) % 256, k * side * side, (k + 1) * side * side)
    return sharp(raw, { raw: { width: side, height: side * frames, channels: 1, pageHeight: side } }).webp({ lossless: true, effort: 0 }).toBuffer()
  }

  it('cleans an ordinary animated logo: 400 x 400, 100 frames (16 M pixels)', async () => {
    const webp = await animation(400, 100)
    expect(webp.length).toBeLessThan(2_000_000)
    expect((await sharp(webp, { animated: true }).metadata()).pages).toBe(100)
    const clean = await cleanImage(webp, 'webp')
    const meta = await sharp(clean, { animated: true }).metadata()
    expect([meta.width, meta.pageHeight, meta.pages]).toEqual([400, 400, 100])
  }, 30_000)

  it('refuses an animation past what a logo needs: frames over 1024 x 1024, or over 20 M pixels together (A4)', async () => {
    const wide = await animation(1100, 2)
    await expect(cleanImage(wide, 'webp')).rejects.toMatchObject({ code: 'too_large', message: 'animations up to 1024 x 1024 pixels' })
    // 512 x 512 x 80 = 21 M pixels
    const long = await animation(512, 80)
    await expect(cleanImage(long, 'webp')).rejects.toMatchObject({ code: 'too_large', message: `animation too large: up to ${MAX_ANIMATION_PIXELS / 1_000_000} megapixels over all frames` })
    // a still image of the same width is fine: the frame limit is for animations
    const still = await sharp({ create: { width: 1100, height: 1100, channels: 3, background: { r: 1, g: 2, b: 3 } } }).webp().toBuffer()
    expect((await sharp(await cleanImage(still, 'webp')).metadata()).width).toBe(1100)
  }, 30_000)

  /** A PNG whose header says `w` x `h` (RGB), with one row of pixel data: a few hundred bytes. */
  const pngHeader = (w: number, h: number) => {
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length)
      const body = Buffer.concat([Buffer.from(type), data])
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(body))
      return Buffer.concat([len, body, crc])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8
    ihdr[9] = 2
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(1 + w * 3))), chunk('IEND', Buffer.alloc(0))])
  }

  it('refuses a still image past 20 M pixels from its header, before any decode (Neon 17 Dec #10)', async () => {
    let pinned = false
    const fetchFn: typeof fetch = async () => {
      pinned = true
      return new Response('{}', { status: 500 })
    }
    const images = new ImageService({} as unknown as QwoopDb, { pinataJwt: 'test-jwt', fetchFn })
    const tooLarge = { code: 'too_large', message: `images up to ${MAX_STILL_PIXELS / 1_000_000} megapixels` }
    // 5000 x 4100: over the still limit (the thumbnail used to decode it first, then the clean said "animation")
    const over = pngHeader(5_000, 4_100)
    expect(over.length).toBeLessThan(2_000)
    await expect(images.upload(over, someone.addr.toString())).rejects.toMatchObject(tooLarge)
    await expect(cleanImage(over, 'png')).rejects.toMatchObject(tooLarge)
    // 10000 x 10000: past the thumbnail's own limit too (it used to come back as "does not open as an image")
    await expect(images.upload(pngHeader(10_000, 10_000), someone.addr.toString())).rejects.toMatchObject(tooLarge)
    expect(pinned).toBe(false)
    expect(decodeQueueLength()).toBe(0)
  })

  it('refuses an animation with too many frames, and says so instead of "does not open as an image"', async () => {
    const webp = await animation(4, MAX_FRAMES + 1)
    const err = await cleanImage(webp, 'webp').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ImageError)
    expect([(err as ImageError).code, (err as ImageError).message]).toEqual(['too_large', `too many frames: animations up to ${MAX_FRAMES} frames`])
    // through upload too, before anything is pinned
    let pinned = false
    const fetchFn: typeof fetch = async () => {
      pinned = true
      return new Response('{}', { status: 500 })
    }
    const db = {} as unknown as QwoopDb
    const images = new ImageService(db, { pinataJwt: 'test-jwt', fetchFn })
    await expect(images.upload(webp, someone.addr.toString())).rejects.toMatchObject({ code: 'too_large', message: `too many frames: animations up to ${MAX_FRAMES} frames` })
    expect(pinned).toBe(false)
    // a file that is not an image keeps its own message
    await expect(images.upload(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]), someone.addr.toString())).rejects.toMatchObject({ code: 'not_an_image', message: 'the file does not open as an image' })
  })
})

describe('a Falcon wallet raising its own fee', () => {
  const withFee = (fee: number) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: someone.addr,
      receiver: someone.addr,
      amount: 0,
      suggestedParams: { fee, flatFee: true, firstValid: 1, lastValid: 21, genesisHash: new Uint8Array(32), genesisID: 'test', minFee: 1_000 },
    })
  const built = algosdk.encodeUnsignedTransaction(withFee(3_000))
  const plain = { falcon: false, carrierIdx: null }

  it('takes a lone transaction whose fee Pera raised by the surcharge, and needs no rebuild then', () => {
    const stxn = new algosdk.SignedTransaction({ txn: withFee(5_000), pqsig: pqsig() })
    expect(signedAsBuilt(stxn, built)).toBe(2_000n)
    expect(checkSignature(stxn, plain, 2_000n)).toBeNull()
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: withFee(3_000), pqsig: pqsig() }), built)).toBe(0n)
  })

  it('follows the transaction under the id it was signed with, the raised fee included (Neon 17 Dec #10)', () => {
    const builtTxn = withFee(3_000)
    const stxn = new algosdk.SignedTransaction({ txn: withFee(5_000), pqsig: pqsig() })
    expect(signedAsBuilt(stxn, built)).toBe(2_000n)
    // the id on chain is the raised one: the built id never lands, so a wait on it would time out
    expect(sentTxid(builtTxn, stxn)).toBe(withFee(5_000).txID())
    expect(sentTxid(builtTxn, stxn)).not.toBe(builtTxn.txID())
    // signed as built: the same id
    expect(sentTxid(builtTxn, new algosdk.SignedTransaction({ txn: withFee(3_000), sig: new Uint8Array(64) }))).toBe(builtTxn.txID())
  })

  it('refuses a lowered fee, a raise past the cap, a plain key, any other change and a grouped transaction', () => {
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: withFee(2_000), pqsig: pqsig() }), built)).toBeNull()
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: withFee(20_000), pqsig: pqsig() }), built)).toBeNull()
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: withFee(5_000), sig: new Uint8Array(64) }), built)).toBeNull()
    const other = withFee(5_000)
    const changed = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: someone.addr, receiver: someone.addr, amount: 1, suggestedParams: { fee: 5_000, flatFee: true, firstValid: 1, lastValid: 21, genesisHash: new Uint8Array(32), genesisID: 'test', minFee: 1_000 } })
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: changed, pqsig: pqsig() }), built)).toBeNull()
    const a = withFee(3_000)
    const b = withFee(1_000)
    algosdk.assignGroupID([a, b])
    const grouped = algosdk.encodeUnsignedTransaction(a)
    const raised = withFee(5_000)
    raised.group = a.group
    expect(signedAsBuilt(new algosdk.SignedTransaction({ txn: raised, pqsig: pqsig() }), grouped)).toBeNull()
    expect(other.fee).toBe(5_000n)
  })

  it('still asks for a rebuild when the raise does not cover the surcharge', () => {
    expect(checkSignature(new algosdk.SignedTransaction({ txn: withFee(4_000), pqsig: pqsig() }), plain, 1_000n)).toMatchObject({ status: 409, error: 'falcon_rebuild' })
  })
})
