// The two recordings `asa-risk --demo` replays, taken from the test fixtures: USDC (an issuer that keeps
// its rights on purpose) and $QWOOP (our own token). npm run demo-data after record-scans.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const at = (p) => new URL(p, import.meta.url)
const scans = JSON.parse(readFileSync(at('../test/fixtures/scans.json'), 'utf8'))
const out = Object.fromEntries(['31566704', '3802719869'].map((id) => [id, { now: scans[id].now, responses: scans[id].responses }]))
mkdirSync(at('../demo/'), { recursive: true })
writeFileSync(at('../demo/recorded.json'), `${JSON.stringify(out)}\n`)
