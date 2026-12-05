// Counts down to the launch time in the <time> element; without JavaScript the date and hour stay as written.
;(() => {
  const el = document.getElementById('countdown')
  if (!el) return
  const at = Date.parse(el.getAttribute('data-at'))
  if (Number.isNaN(at)) return
  const pad = (n) => String(n).padStart(2, '0')
  const tick = () => {
    const left = Math.max(0, Math.floor((at - Date.now()) / 1000))
    if (left === 0) {
      el.textContent = 'launching now'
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
