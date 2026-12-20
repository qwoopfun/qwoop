#!/usr/bin/env node
/**
 * Visual regression for the site, local only and without new dependencies: the installed Chrome,
 * driven over the DevTools protocol (Node's built-in WebSocket), screenshots the site in demo mode
 * (no API, fixed demo clock) and compares each shot pixel by pixel with its reference, in a canvas
 * inside Chrome itself.
 *
 *   npm run build -w @qwoop/web            (without NEXT_PUBLIC_QWOOP_API: demo mode)
 *   node scripts/visual-regression.mjs --update   writes the references (.visual/baseline)
 *   node scripts/visual-regression.mjs            compares; diffs go to .visual/diff, exit 1 on a change
 *
 * Options: --chrome=<path>, --port=<n> (next start, default 3999), --only=<route substring> (write it
 * without the leading slash in Git Bash, which turns "/about" into a Windows path: --only=about).
 * The references stay on this machine (.visual is ignored by git): they are only comparable with
 * the same Chrome, fonts and OS.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WEB = join(ROOT, 'apps', 'web')
const OUT = join(ROOT, '.visual')
const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt
const UPDATE = process.argv.includes('--update')
const CHROME = arg('chrome', process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome')
const PORT = Number(arg('port', '3999'))
const ONLY = arg('only', '')
const DEBUG_PORT = 9333 + Math.floor(Math.random() * 500)

// a changed pixel: any channel off by more than this; a shot fails above this many changed pixels (a
// 48 px empty-state glyph is about 86 pixels, so a lost icon fails; Neon, 20 Dec)
const CHANNEL_TOLERANCE = 8
const MAX_CHANGED_PIXELS = 20

const ROUTES = ['/', '/coins', '/market', '/t/3310198442', '/launch', '/stats', '/status', '/transparency', '/vote', '/burn', '/me', '/about', '/docs', '/roadmap', '/risks', '/no-such-page']
// responses read from the chain at run time, replaced by a committed copy (refresh it with: curl -s https://qwoop.fun/transparency/data)
const FIXTURES = [['*/transparency/data*', 'scripts/visual-fixtures/transparency-data.json']]
const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, mobile: false },
  { name: 'phone', width: 390, height: 844, mobile: true },
]

// before any page script: a fixed clock and a seeded Math.random, so relative times and any jitter repeat
const FREEZE = `(() => {
  const T = ${Date.UTC(2026, 11, 3, 18, 5, 0)};
  const D = Date;
  class F extends D { constructor(...a) { super(...(a.length ? a : [T])) } static now() { return T } }
  globalThis.Date = F;
  let s = 42; Math.random = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  document.addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style');
    st.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(st);
  });
})()`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const slug = (route, vp) => `${vp}${route === '/' ? '-home' : route.replace(/[^a-z0-9]+/gi, '-')}`.replace(/-+$/, '')

async function waitFor(url, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const r = await fetch(url)
      if (r.status < 500) return
    } catch {}
    await sleep(300)
  }
  throw new Error(`${url} did not answer in ${ms} ms`)
}

/** A minimal DevTools protocol client over one browser WebSocket, with flattened sessions. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((ok, no) => {
    ws.onopen = ok
    ws.onerror = no
  })
  let id = 0
  const pending = new Map()
  const listeners = []
  // Chrome gone: every call still waiting fails instead of hanging the run
  ws.onclose = () => {
    for (const { no } of pending.values()) no(new Error('the DevTools connection closed'))
    pending.clear()
  }
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { ok, no } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? no(new Error(m.error.message)) : ok(m.result)
    } else for (const l of listeners) l(m)
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, no) => {
      if (ws.readyState !== WebSocket.OPEN) return no(new Error('the DevTools connection is closed'))
      const n = ++id
      pending.set(n, { ok, no })
      ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const once = (method, sessionId, ms = 30_000) =>
    new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error(`timeout waiting for ${method}`)), ms)
      const l = (m) => {
        if (m.method === method && m.sessionId === sessionId) {
          clearTimeout(t)
          listeners.splice(listeners.indexOf(l), 1)
          ok(m.params)
        }
      }
      listeners.push(l)
    })
  const on = (method, fn) => listeners.push((m) => m.method === method && fn(m.params, m.sessionId))
  return { send, once, on, close: () => ws.close() }
}

/** Compares two PNGs (base64) in the page: share of changed pixels and a diff image (changed in red). */
const COMPARE = `async (a, b) => {
  const load = (s) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = 'data:image/png;base64,' + s });
  const [ia, ib] = await Promise.all([load(a), load(b)]);
  if (ia.width !== ib.width || ia.height !== ib.height) return { size: [ia.width, ia.height, ib.width, ib.height] };
  const w = ia.width, h = ia.height;
  const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
  g.drawImage(ia, 0, 0); const da = g.getImageData(0, 0, w, h).data;
  g.clearRect(0, 0, w, h); g.drawImage(ib, 0, 0); const img = g.getImageData(0, 0, w, h); const db = img.data;
  let changed = 0;
  for (let i = 0; i < da.length; i += 4) {
    const off = Math.abs(da[i] - db[i]) > ${CHANNEL_TOLERANCE} || Math.abs(da[i + 1] - db[i + 1]) > ${CHANNEL_TOLERANCE} || Math.abs(da[i + 2] - db[i + 2]) > ${CHANNEL_TOLERANCE};
    if (off) { changed++; db[i] = 255; db[i + 1] = 0; db[i + 2] = 64; db[i + 3] = 255 } else { db[i + 3] = 60 }
  }
  g.putImageData(img, 0, 0);
  const blob = await c.convertToBlob({ type: 'image/png' });
  const buf = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
  return { share: changed / (w * h), changed, diff: btoa(bin) };
}`

/** Stops a process with its children: on Windows `kill` would leave Chrome's helpers holding the profile. */
function killTree(p) {
  if (!p || p.exitCode !== null || p.pid === undefined) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' })
  else p.kill('SIGTERM')
}

/** Refuses a port something already answers on: the run would shoot that server instead of this build. */
const assertPortFree = (port) =>
  new Promise((ok, no) => {
    const srv = createServer()
    srv.once('error', () => no(new Error(`port ${port} is taken: stop what runs there or pass --port=<n>`)))
    srv.listen(port, '127.0.0.1', () => srv.close(ok))
  })

async function main() {
  if (!existsSync(join(WEB, '.next', 'BUILD_ID'))) throw new Error('build the site first: npm run build -w @qwoop/web')
  if (process.env.NEXT_PUBLIC_QWOOP_API) throw new Error('unset NEXT_PUBLIC_QWOOP_API: the references are taken in demo mode')
  if (!existsSync(CHROME)) throw new Error(`no Chrome at ${CHROME}: pass --chrome=<path>`)
  for (const d of ['baseline', 'current', 'diff']) mkdirSync(join(OUT, d), { recursive: true })
  await assertPortFree(PORT)
  // next wherever npm put it (hoisted to the root or in the workspace)
  const nextBin = createRequire(join(WEB, 'package.json')).resolve('next/dist/bin/next')

  let next
  let chrome
  let profile
  let cdp
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    cdp?.close()
    killTree(chrome)
    killTree(next)
    await sleep(800)
    if (profile) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
      } catch (e) {
        console.error(`could not remove the Chrome profile ${profile}: ${e.message}`)
      }
    }
  }
  const stop = (code) => () => void cleanup().finally(() => process.exit(code))
  process.once('SIGINT', stop(130))
  process.once('SIGTERM', stop(143))

  let failed = 0
  try {
    // UTC on the server too, so a date rendered there does not move with the machine's time zone
    next = spawn(process.execPath, [nextBin, 'start', '-p', String(PORT)], { cwd: WEB, stdio: 'ignore', env: { ...process.env, NEXT_PUBLIC_QWOOP_API: '', TZ: 'UTC' } })
    next.once('exit', (code) => {
      if (!cleaned) console.error(`next start stopped (exit ${code})`)
    })
    profile = mkdtempSync(join(tmpdir(), 'qwoop-visual-'))
    chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--font-render-hinting=none', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
    await waitFor(`http://127.0.0.1:${PORT}/`, 60_000)
    if (next.exitCode !== null) throw new Error('next start did not stay up')
    await waitFor(`http://127.0.0.1:${DEBUG_PORT}/json/version`, 30_000)
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json()
    cdp = await connect(webSocketDebuggerUrl)
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, s)
    await cdp.send('Runtime.enable', {}, s)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FREEZE }, s)
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, s)
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' }, s)
    // live chain data behind a demo page: served from a fixed copy, so a growing treasury is not a diff
    await cdp.send('Fetch.enable', { patterns: FIXTURES.map(([url]) => ({ urlPattern: url, requestStage: 'Request' })) }, s)
    cdp.on('Fetch.requestPaused', ({ requestId, request }, sid) => {
      const hit = FIXTURES.find(([url]) => request.url.includes(url.replaceAll('*', '')))
      const body = hit ? readFileSync(join(ROOT, hit[1])).toString('base64') : undefined
      void cdp
        .send(hit ? 'Fetch.fulfillRequest' : 'Fetch.continueRequest', hit ? { requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body } : { requestId }, sid)
        .catch((e) => console.error(`fixture ${request.url}: ${e.message}`))
    })

    for (const vp of VIEWPORTS)
      for (const route of ROUTES) {
        if (ONLY && !route.includes(ONLY)) continue
        const name = slug(route, vp.name)
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile }, s)
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: vp.mobile }, s)
        const loaded = cdp.once('Page.loadEventFired', s)
        const nav = await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}${route}` }, s)
        // a failed load (server gone, refused) must never become a reference
        if (nav.errorText) throw new Error(`${route} did not load: ${nav.errorText}`)
        await loaded
        await cdp.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true }, s)
        await sleep(1200)
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, s)
        writeFileSync(join(OUT, 'current', `${name}.png`), Buffer.from(data, 'base64'))
        const ref = join(OUT, 'baseline', `${name}.png`)
        if (UPDATE || !existsSync(ref)) {
          writeFileSync(ref, Buffer.from(data, 'base64'))
          rmSync(join(OUT, 'diff', `${name}.png`), { force: true })
          console.log(`${UPDATE ? 'reference' : 'new reference'}  ${name}`)
          continue
        }
        const expr = `(${COMPARE})(${JSON.stringify(readFileSync(ref).toString('base64'))}, ${JSON.stringify(data)})`
        const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, s)
        if (exceptionDetails) throw new Error(`compare failed on ${name}: ${exceptionDetails.text}`)
        const r = result.value
        if (r.size) {
          failed++
          console.log(`SIZE     ${name}: ${r.size[0]}x${r.size[1]} -> ${r.size[2]}x${r.size[3]}`)
        } else if (r.changed > MAX_CHANGED_PIXELS) {
          failed++
          writeFileSync(join(OUT, 'diff', `${name}.png`), Buffer.from(r.diff, 'base64'))
          console.log(`CHANGED  ${name}: ${r.changed} pixels, ${(r.share * 100).toFixed(3)}% (.visual/diff/${name}.png)`)
        } else {
          rmSync(join(OUT, 'diff', `${name}.png`), { force: true })
          console.log(`same     ${name}${r.changed ? ` (${r.changed} pixels within tolerance)` : ''}`)
        }
      }
  } finally {
    await cleanup()
  }
  if (failed) {
    console.log(`\n${failed} shot(s) changed. If the change is intended: node scripts/visual-regression.mjs --update`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
