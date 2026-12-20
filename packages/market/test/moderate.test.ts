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

  // CodeQL js/redos: the old "only links" pattern took seconds on ~130 characters of the first shape, and
  // "n+n+" in a slur pattern took 557 ms on 20,000. Ten times the API's 2,000-character limit, after a warm-up
  // call, under a bound a quadratic pattern cannot meet on this size and a slow CI runner still can.
  it.each([
    'www.' + '!www.'.repeat(4_000) + ' x y',
    'https://' + 'a'.repeat(20_000) + ' !',
    ('www.a ' + '\t').repeat(3_000) + '!',
    'x '.repeat(10_000),
    'tra' + 'n'.repeat(20_000) + 'x',
    'f' + 'a'.repeat(10_000) + 'g' + 'o'.repeat(10_000) + 'x',
    'ni' + 'g'.repeat(10_000) + 'e'.repeat(10_000) + 'x',
    'mother ' + 'f'.repeat(5_000) + 'u'.repeat(5_000) + 'c'.repeat(5_000) + 'k'.repeat(5_000) + 'x',
    'a'.repeat(10_000) + 's'.repeat(10_000) + 'x',
  ])('stays fast on hostile text (%#)', (t) => {
    textProblem('warm up')
    const start = performance.now()
    textProblem(t)
    expect(performance.now() - start).toBeLessThan(300)
  })

  it('reads hostile text with words in it as text, not as a bare link', () => {
    expect(textProblem('www.' + '!www.'.repeat(400) + ' x y') ?? '').not.toMatch(/bare link/)
  })

  // the same answers as the old single pattern on whitespace and prefixes (28 cases compared on 20 Dec)
  it.each([
    ['www.a.com\u00a0https://b.c', true],
    ['www.a.com\u2028ipfs://x', true],
    ['www.a.com\u2003http://b', true],
    ['www.a\u00a0b', false],
    ['WWW.A.COM HTTPS://B.C', true],
    ['ftp://a.b', false],
    ['www.', false],
    ['http://', false],
  ])('treats %j as links only: %s', (t, bare) => {
    expect(textProblem(t) === 'Add a few words on why: a bare link is not a call.').toBe(bare)
  })

  it('still refuses several bare links, and lets a link with words through', () => {
    expect(textProblem('www.a.com   https://b.c\nipfs://x')).toMatch(/bare link/)
    expect(textProblem('www.' + '!www.'.repeat(400))).toMatch(/bare link/)
    expect(textProblem('look https://x.com/a')).toBeNull()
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
