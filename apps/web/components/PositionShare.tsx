'use client'

import { cleanLabel } from '@qwoop/market'
import { useEffect, useState } from 'react'
import { fmtPct, fmtPrice, fmtTokens } from '@/lib/format'
import { Icon } from './Icon'

export interface ShareFacts {
  readonly ticker: string
  readonly asset: string
  readonly tokens: number
  /** Average buy price and the last price, in ALGO per token. */
  readonly avg: number | null
  readonly price: number
  /** Profit in basis points, realised and unrealised together; null when the cost is not known. */
  readonly bps: number | null
}

const W = 1200
const H = 675
const C = { bg: '#000d1a', grid: '#0d1d30', line: '#1d334d', tx: '#e6eef7', mut: '#6b829c', sky: '#a5dbfb', link: '#788bff', up: '#3dffb0', dn: '#ff4d6d' }

// loaded once per page: the tap then waits for no network, so the share sheet still counts as the tap's (iOS)
const images = new Map<string, Promise<HTMLImageElement>>()
function loadImage(src: string): Promise<HTMLImageElement> {
  let p = images.get(src)
  if (!p) {
    p = new Promise((ok, no) => {
      const i = new Image()
      i.onload = () => ok(i)
      i.onerror = no
      i.src = src
    })
    p.catch(() => images.delete(src))
    images.set(src, p)
  }
  return p
}

/** The card, drawn with the page's own fonts on a 2D canvas: facts only, with the time it was made. */
export async function drawPositionCard(f: ShareFacts): Promise<Blob> {
  await document.fonts.ready
  const family = getComputedStyle(document.body).fontFamily
  const mono = getComputedStyle(document.documentElement).getPropertyValue('--font-geist-mono').trim() || 'monospace'
  const cv = document.createElement('canvas')
  cv.width = W
  cv.height = H
  const g = cv.getContext('2d')
  if (!g) throw new Error('no canvas')
  g.fillStyle = C.bg
  g.fillRect(0, 0, W, H)
  // the quiet grid and the top rail of every Qwoop card
  g.strokeStyle = C.grid
  g.lineWidth = 1
  for (let x = 0; x <= W; x += 48) {
    g.beginPath()
    g.moveTo(x + 0.5, 0)
    g.lineTo(x + 0.5, H)
    g.stroke()
  }
  for (let y = 0; y <= H; y += 48) {
    g.beginPath()
    g.moveTo(0, y + 0.5)
    g.lineTo(W, y + 0.5)
    g.stroke()
  }
  const rail = g.createLinearGradient(0, 0, W, 0)
  rail.addColorStop(0, C.link)
  rail.addColorStop(1, C.sky)
  g.fillStyle = rail
  g.fillRect(0, 0, W, 4)

  try {
    g.drawImage(await loadImage('/icon.svg'), 56, 44, 52, 52)
  } catch {
    // no mark: the name alone
  }
  g.fillStyle = C.tx
  g.font = `600 34px ${family}`
  g.textBaseline = 'middle'
  g.fillText('qwoop', 122, 71)
  g.fillStyle = C.mut
  g.font = `500 24px ${mono}`
  g.textAlign = 'right'
  g.fillText('MY POSITION · ON ALGORAND', W - 56, 71)
  g.textAlign = 'left'

  // the ticker as the hero, the change next to it
  g.textBaseline = 'alphabetic'
  g.fillStyle = C.tx
  const ticker = `$${cleanLabel(f.ticker) || 'TOKEN'}`
  const tSize = ticker.length > 9 ? 96 : 128
  g.font = `600 ${tSize}px ${family}`
  g.fillText(ticker, 56, 250, 760)
  if (f.bps !== null) {
    const tw = g.measureText(ticker).width
    g.fillStyle = f.bps > 0 ? C.up : f.bps < 0 ? C.dn : C.sky
    g.font = `600 64px ${family}`
    g.fillText(fmtPct(f.bps / 100), Math.min(56 + tw, 816) + 28, 250, 300)
  }

  // the dock: what was paid, what it is now, what is held
  const cells: [string, string][] = [
    ['AVG BUY, ALGO', f.avg !== null ? fmtPrice(f.avg) : '—'],
    ['PRICE NOW, ALGO', fmtPrice(f.price)],
    ['HOLDING', fmtTokens(f.tokens)],
  ]
  const dx = 56
  const dy = 330
  const dw = W - 112
  const dh = 150
  g.fillStyle = '#0a1828'
  g.strokeStyle = C.line
  g.lineWidth = 2
  g.beginPath()
  g.roundRect(dx, dy, dw, dh, 16)
  g.fill()
  g.stroke()
  const cw = dw / cells.length
  cells.forEach(([label, value], i) => {
    const x = dx + i * cw
    if (i > 0) {
      g.beginPath()
      g.moveTo(x, dy)
      g.lineTo(x, dy + dh)
      g.stroke()
    }
    g.fillStyle = C.mut
    g.font = `500 24px ${mono}`
    g.fillText(label, x + 28, dy + 52)
    g.fillStyle = C.tx
    g.font = `600 52px ${family}`
    g.fillText(value, x + 28, dy + 116, cw - 48)
  })

  // when, where, and what it is not
  const when = new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
  g.fillStyle = C.sky
  g.font = `500 26px ${mono}`
  g.fillText(`qwoop.fun/t/${f.asset}`, 56, 560)
  g.fillStyle = C.mut
  g.font = `500 22px ${mono}`
  g.fillText(`${when} UTC · estimated from indexed trades`, 56, 600)
  g.textAlign = 'right'
  g.fillText('Not investment advice.', W - 56, 600)

  return new Promise((ok, no) => cv.toBlob((b) => (b ? ok(b) : no(new Error('no image'))), 'image/png'))
}

/** One tap: the position as a PNG card, through the phone's share sheet, or downloaded on a desktop. */
export function PositionShare({ f }: { f: ShareFacts }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    loadImage('/icon.svg').catch(() => undefined)
  }, [])
  const go = async () => {
    setBusy(true)
    setFailed(false)
    try {
      const blob = await drawPositionCard(f)
      const tick = cleanLabel(f.ticker)
      const slug = tick.toLowerCase().replace(/[^a-z0-9_-]+/g, '') || 'token'
      const file = new File([blob], `qwoop-${slug}-position.png`, { type: 'image/png' })
      const url = `https://qwoop.fun/t/${f.asset}`
      const download = () => {
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = file.name
        a.click()
        // iOS asks before it saves: the file stays reachable for a minute
        window.setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
      }
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], text: `$${tick || 'token'} on Qwoop · ${url}` })
        } catch (e) {
          // a closed share sheet is not an error; any other refusal (iOS drops the tap after the drawing) downloads
          if (!(e instanceof DOMException && e.name === 'AbortError')) download()
        }
      } else download()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" className="linkish pos-share" disabled={busy} onClick={() => void go()} title="A PNG card of this position: average buy, price now, change, the time it was made">
      <Icon name="share" size={14} />
      {busy ? 'Drawing…' : failed ? 'Try again' : 'Share card'}
    </button>
  )
}
