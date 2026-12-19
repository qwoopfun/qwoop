/**
 * Two display choices kept in this browser (D7): compact table rows and a sound on a confirmed trade. Both are off
 * until the person turns them on, from the command palette.
 */

const KEY = 'qwoop:prefs'

export interface Prefs {
  readonly compact: boolean
  readonly sound: boolean
}

const OFF: Prefs = { compact: false, sound: false }

export function readPrefs(): Prefs {
  if (typeof window === 'undefined') return OFF
  try {
    const j = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<Prefs> | null
    return { compact: j?.compact === true, sound: j?.sound === true }
  } catch {
    return OFF
  }
}

export function writePrefs(p: Prefs): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(p))
  } catch {
    // storage blocked: the choice holds until the page closes
  }
  applyPrefs(p)
}

/** The compact rows are one attribute on <html>: the tables' CSS reads it. */
export function applyPrefs(p: Prefs): void {
  if (typeof document === 'undefined') return
  if (p.compact) document.documentElement.dataset.density = 'compact'
  else delete document.documentElement.dataset.density
}

let ctx: AudioContext | null = null

/**
 * A confirmed trade, as two short sine tones (520 Hz then 780 Hz, 90 ms, quiet), made by the browser: no audio file.
 * Only when the person turned the sound on.
 */
export function chime(): void {
  if (typeof window === 'undefined' || !readPrefs().sound) return
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return
    ctx ??= new AC()
    if (ctx.state !== 'running') void ctx.resume().catch(() => undefined)
    const t = ctx.currentTime
    for (const [f, at] of [
      [520, 0],
      [780, 0.045],
    ] as const) {
      const o = ctx.createOscillator()
      const g = ctx.createGain()
      o.type = 'sine'
      o.frequency.value = f
      g.gain.setValueAtTime(0.0001, t + at)
      g.gain.exponentialRampToValueAtTime(0.08, t + at + 0.008)
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.045)
      o.connect(g).connect(ctx.destination)
      o.start(t + at)
      o.stop(t + at + 0.05)
    }
  } catch {
    // no audio here: the toast still shows
  }
}
