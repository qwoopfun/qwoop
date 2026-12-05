// Counts down to the launch time in the <time> element; without JavaScript the date and hour stay as written.
// From the launch time on, it checks qwoop.fun every 20-30 s and reloads once the app is served there instead of this teaser.
;(() => {
  const el = document.getElementById('countdown')
  if (!el) return
  const at = Date.parse(el.getAttribute('data-at'))
  if (Number.isNaN(at)) return
  const pad = (n) => String(n).padStart(2, '0')
  // qwoop.fun is the address that moves to the app; other hosts (www, *.vercel.app) send the visitor there.
  const home = /^(qwoop\.fun|localhost|127\.0\.0\.1)$/.test(location.hostname)
  // One check at a time, with random jitter so open tabs don't all hit at the same second.
  const later = () => setTimeout(check, 20000 + Math.floor(Math.random() * 10000))
  const check = () => {
    // Hidden tabs wait until they are shown again.
    if (document.hidden) return document.addEventListener('visibilitychange', check, { once: true })
    // Errors, offline and the teaser itself keep waiting; leaving happens only on a good answer.
    fetch(location.href, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((html) => {
        if (!html) return later()
        if (!home) return location.replace('https://qwoop.fun/')
        if (html.includes('src="countdown.js"')) return later()
        location.reload()
      }, later)
  }
  const tick = () => {
    const left = Math.max(0, Math.floor((at - Date.now()) / 1000))
    if (left === 0) {
      el.textContent = 'launching now · stay on this page'
      later()
      return
    }
    const h = Math.floor(left / 3600)
    const m = Math.floor((left % 3600) / 60)
    const s = left % 60
    el.textContent = `launching in ${h}h ${pad(m)}m ${pad(s)}s`
    setTimeout(tick, 1000 - (Date.now() % 1000))
  }
  tick()
})()
