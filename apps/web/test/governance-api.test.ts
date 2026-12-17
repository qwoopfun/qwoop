import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../lib/api'
import { governance } from '../lib/governance'

/** The vote page shows what the API says (17 Dec: a Falcon vote refused with a bare "bad request" showed a generic failure). */
const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('governance calls', () => {
  const vote = { address: 'A'.repeat(58), option: 0, at: 1, signedTxn: 'x'.repeat(20) }

  it("a refused vote carries the API's own message", async () => {
    answer(401, { error: 'signature_invalid', message: "The signature is not this wallet's key. Nothing was counted." })
    const e = await governance.vote('1', vote).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 401, code: 'signature_invalid', message: "The signature is not this wallet's key. Nothing was counted." })
  })

  it('a submission outside the team comes back pending, a team one open', async () => {
    answer(202, { status: 'pending', requestId: '7', kind: 'poll', days: 7 })
    expect(await governance.propose({ kind: 'poll', title: 'Burn it?', body: 'x', options: ['Yes', 'No'], days: 7 })).toMatchObject({ status: 'pending', requestId: '7' })
    answer(200, { status: 'open', id: '3' })
    expect(await governance.propose({ kind: 'standard', title: 'List it?', body: 'x', days: 7 })).toMatchObject({ status: 'open', id: '3' })
  })

  it('a refused submission says how much must be locked', async () => {
    answer(403, { error: 'not_enough_locked', message: 'Proposals come from the team. To submit one for review, lock at least 10,000,000 $QWOOP (1% of the supply)...' })
    await expect(governance.propose({ kind: 'poll', title: 'Burn it?', body: 'x', options: ['Yes', 'No'], days: 7 })).rejects.toThrow(/1% of the supply/)
  })

  it("the author's own submissions, with the rejection reason", async () => {
    answer(200, { enabled: true, requests: [{ id: '7', status: 'rejected', rejectReason: 'Duplicate of #1' }] })
    expect((await governance.mine()).requests?.[0]).toMatchObject({ status: 'rejected', rejectReason: 'Duplicate of #1' })
  })
})
