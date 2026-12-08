import { describe, expect, it } from 'vitest'
import { parseThesis, textProblem, thesisNote } from '../src/index.js'

describe('textProblem', () => {
  // the calls hidden by hand on 8 Dec, which the filter must now refuse on its own
  it.each([
    'Whoever dumped die motherfuckers',
    'Eat shit you assholes',
    'Assholes let me get out',
    'Tf is wrong with you broke ass dev .. pump it',
    'N I G G E R S'.replace(/ /g, ''),
    'n1gg3r',
    'n.i.g.g.a',
    'fuck you dev',
    'kys',
    'you are a retard',
  ])('refuses %j', (t) => {
    expect(textProblem(t)).not.toBeNull()
  })

  it.each(['hi', 'AaDS'.slice(0, 2), '🚀🚀🚀', '100x', '   '])('refuses %j as empty', (t) => {
    expect(textProblem(t)).not.toBeNull()
  })

  it.each(['ipfs://bafybeicthl47jv7sj6fjxfbsgzffmncxszxst4zxl7erwtrtklmox7uwea', 'https://x.com/a/status/1', 'www.example.com https://a.b'])('refuses the bare link %j', (t) => {
    expect(textProblem(t)).toMatch(/bare link/)
  })

  // what people really wrote and what must keep working: price talk, FUD, swearing that is not aimed at anyone
  it.each([
    'guys why we dumping so hard',
    'Easy 100x from here💹',
    '-68% from ath this is best chance to load tf up',
    'Bounced exactly on the 0.786 fib level (72k).\nNow we should go to 1.618 (420k).',
    'raid this hard boys: https://x.com/comfyrelax/status/2129999149462405402',
    'top holders have to chill a little bit and trimm',
    'fucking bullish on this',
    'this shitcoin will run',
    'fun i gave it a try',
    'Nigeria and Niger are on Algorand too',
    'Tinyman pool is deep enough now',
    'LFG',
    'qwoop qwoop',
    'The cat on Algorand. 🐈',
    'Can the #1 holder please trim to sub 4%?',
    'scunthorpe fans holding',
    'class assholder',
  ])('lets %j through', (t) => {
    expect(textProblem(t)).toBeNull()
  })

  it('never throws', () => {
    for (const t of ['', '\u0000', '\ud800', 'x'.repeat(5_000), '$$$$', '@@@']) expect(() => textProblem(t)).not.toThrow()
  })
})

describe('parseThesis with the filter', () => {
  it('drops an insulting thesis from the index', () => {
    expect(parseThesis(thesisNote('buy', 'eat shit you assholes'))).toBeNull()
  })
  it('keeps an ordinary one', () => {
    expect(parseThesis(thesisNote('buy', 'bought the dip, the team ships'))).toEqual({ kind: 'buy', body: 'bought the dip, the team ships' })
  })
})
