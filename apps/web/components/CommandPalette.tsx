'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { api, type MarketToken } from '@/lib/api'
import { type Command, assetIdOf, rank } from '@/lib/commands'
import { type Prefs, applyPrefs, chime, readPrefs, writePrefs } from '@/lib/prefs'
import { askSide } from '@/lib/tradeDock'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { otherDialogOpen, shortcutQuiet } from '@/lib/keys'
import { cleanLabel } from '@qwoop/market'
import { Icon } from './Icon'
import { openWallet } from './Wallet'

/** Anything else on the page can open the palette with this event (the top bar's ⌘K button). */
export const PALETTE_EVENT = 'qwoop:palette'
export const openPalette = (): void => {
  window.dispatchEvent(new Event(PALETTE_EVENT))
}

interface Row {
  readonly key: string
  readonly group: 'Tokens' | 'Pages' | 'Actions'
  readonly label: string
  readonly sub?: string
  readonly run: () => void
  readonly state?: string
}


export const SHORTCUTS: readonly [string, string][] = [
  ['⌘ K  /  Ctrl K', 'Open this palette: pages, tokens, settings'],
  ['/', 'Search any Algorand token'],
  ['B', 'Buy: the trade panel on Buy, cursor in the amount'],
  ['S', 'Sell: the trade panel on Sell, cursor in the amount'],
  ['1 – 4', 'Your first four amount presets (with the cursor outside the amount)'],
  ['Alt R', 'Chart: back to the latest candles'],
  ['?', 'This list'],
  ['Esc', 'Close a dialog, a menu or the trade sheet'],
]

/**
 * The command palette (D7): ⌘K or Ctrl+K anywhere. Type to find a page, a token (any Algorand token with a
 * Tinyman pool, or an asset id) or a setting; arrows to move, Enter to go. It also carries the trade keys on a
 * token page: B and S switch the panel's side, 1 to 4 pick a preset. Nothing here signs or sends anything.
 */
export function CommandPalette() {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [help, setHelp] = useState(false)
  const [q, setQ] = useState('')
  const [at, setAt] = useState(0)
  const [tokens, setTokens] = useState<readonly MarketToken[]>([])
  const [prefs, setPrefs] = useState<Prefs>({ compact: false, sound: false })
  const [note, setNote] = useState('')
  const list = useRef<HTMLUListElement>(null)
  const id = useId()

  // the saved choices, applied once in the browser
  useEffect(() => {
    const p = readPrefs()
    setPrefs(p)
    applyPrefs(p)
  }, [])

  const close = useCallback(() => {
    setOpen(false)
    setHelp(false)
    setQ('')
    setTokens([])
    setNote('')
  }, [])
  const box = useFocusTrap<HTMLDivElement>(open, { onEscape: close, initial: 'input' })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        // not on top of another dialog (the wallet, the swap settings): Escape that one first
        if (!open && otherDialogOpen()) return
        e.preventDefault()
        if (open) close()
        else {
          setHelp(false)
          setOpen(true)
        }
        return
      }
      if (open) return
      // the trade keys and ? may act inside the phone's trade sheet, nowhere else a dialog is open
      const side = document.querySelector<HTMLElement>('.tsplit .tside')
      if (shortcutQuiet(e, side?.classList.contains('is-sheet') ? side : null)) return
      if (e.key === '?') {
        e.preventDefault()
        setHelp(true)
        setOpen(true)
        return
      }
      // the trade keys work on a page with a trade panel in view: on a phone only while its sheet is open
      if (!side || (window.matchMedia('(max-width: 1023px)').matches && !side.classList.contains('is-sheet'))) return
      const k = e.key.toLowerCase()
      if (k === 'b' || k === 's') {
        e.preventDefault()
        // the panel switches side at once and selects the amount, or does nothing while a trade is being signed
        askSide(k === 'b' ? 'buy' : 'sell', true)
      } else if (/^[1-4]$/.test(e.key)) {
        const b = side.querySelectorAll<HTMLButtonElement>('.preset-row button')[Number(e.key) - 1]
        if (b && !b.disabled) {
          e.preventDefault()
          b.click()
        }
      }
    }
    const onOpen = () => {
      setHelp(false)
      setOpen(true)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener(PALETTE_EVENT, onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(PALETTE_EVENT, onOpen)
    }
  }, [open, close])

  // tokens from the Market search, a moment after the typing stops
  useEffect(() => {
    const v = q.trim()
    // the last query's tokens go at once: Enter never opens a result for words no longer typed
    setTokens([])
    if (!open || v.length < 2 || assetIdOf(v)) return
    let live = true
    const t = window.setTimeout(() => {
      api
        .marketTokens(`q=${encodeURIComponent(v)}&limit=6`)
        .then((r) => live && setTokens(r.tokens.slice(0, 6)))
        .catch(() => live && setTokens([]))
    }, 180)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [q, open])

  const go = useCallback(
    (href: string) => {
      close()
      router.push(href)
    },
    [close, router],
  )

  const act = useCallback(
    (c: Command) => {
      if (c.id === 'connect') {
        close()
        openWallet()
      } else if (c.id === 'copy-link') {
        void navigator.clipboard?.writeText(window.location.href).then(
          () => setNote('Link copied'),
          () => setNote('Could not copy the link'),
        )
      } else if (c.id === 'density') {
        const p = { ...prefs, compact: !prefs.compact }
        setPrefs(p)
        writePrefs(p)
      } else if (c.id === 'sound') {
        const p = { ...prefs, sound: !prefs.sound }
        setPrefs(p)
        writePrefs(p)
        // a turned-on sound plays once, so its volume is known before a trade
        if (p.sound) chime()
      } else if (c.id === 'shortcuts') setHelp(true)
    },
    [close, prefs],
  )

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const asset = assetIdOf(q)
    if (asset) out.push({ key: `asset-${asset}`, group: 'Tokens', label: `Open asset ${asset}`, sub: 'On the Market', run: () => go(`/m/${asset}`) })
    for (const t of tokens) {
      // names and tickers are anyone's on Algorand: cleaned of direction marks and invisible characters
      const name = cleanLabel(t.name ?? '')
      const unit = cleanLabel(t.unitName ?? '')
      out.push({ key: `t-${t.assetId}`, group: 'Tokens', label: name || unit || t.assetId, sub: unit ? `${unit} · ${t.assetId}` : t.assetId, run: () => go(`/m/${t.assetId}`) })
    }
    for (const c of rank(q)) {
      if (c.kind === 'page' && c.href) out.push({ key: c.id, group: 'Pages', label: c.label, run: () => go(c.href!) })
      else if (c.kind === 'action') {
        const state = c.id === 'density' ? (prefs.compact ? 'on' : 'off') : c.id === 'sound' ? (prefs.sound ? 'on' : 'off') : c.hint
        out.push({ key: c.id, group: 'Actions', label: c.label, run: () => act(c), ...(state ? { state } : {}) })
      }
    }
    return out
  }, [q, tokens, prefs, go, act])

  // the highlighted row stays in range and in view
  useEffect(() => setAt(0), [q])
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [at])

  if (!open) return null

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setAt((i) => (rows.length ? (i + 1) % rows.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setAt((i) => (rows.length ? (i - 1 + rows.length) % rows.length : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      rows[at]?.run()
    }
  }

  let last: Row['group'] | null = null
  return (
    <div className="cmdk-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={box} className="cmdk" role="dialog" aria-modal="true" aria-label={help ? 'Keyboard shortcuts' : 'Command palette'}>
        {help ? (
          <div className="cmdk-help">
            <div className="cmdk-help-head">
              <b>Keyboard shortcuts</b>
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the help replaces the focused input */}
              <button type="button" className="linkish" autoFocus onClick={() => setHelp(false)}>
                Back
              </button>
            </div>
            <dl>
              {SHORTCUTS.map(([k, v]) => (
                <div key={k}>
                  <dt>
                    <kbd>{k}</kbd>
                  </dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <p className="fine">No key signs anything: a trade always ends in your wallet.</p>
          </div>
        ) : (
          <>
            <div className="cmdk-in">
              <Icon name="search" size={16} />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={onInputKey}
                placeholder="Go to a page, a token or a setting…"
                aria-label="Search pages, tokens and settings"
                role="combobox"
                aria-expanded="true"
                aria-controls={`${id}-list`}
                aria-activedescendant={rows[at] ? `${id}-${at}` : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <kbd aria-hidden>esc</kbd>
            </div>
            <ul ref={list} id={`${id}-list`} className="cmdk-list" role="listbox" aria-label="Results">
              {rows.length === 0 && <li className="cmdk-none">Nothing found for “{q.trim()}”.</li>}
              {rows.map((r, i) => {
                const head = r.group !== last
                last = r.group
                return (
                  <li key={r.key} role="presentation">
                    {head && <span className="cmdk-group" aria-hidden>{r.group}</span>}
                    <div id={`${id}-${i}`} data-i={i} role="option" aria-selected={i === at} className={`cmdk-row${i === at ? ' on' : ''}`} onMouseMove={() => i !== at && setAt(i)} onClick={() => r.run()}>
                      <span className="cmdk-label">{r.label}</span>
                      {r.sub && <span className="cmdk-sub tnum">{r.sub}</span>}
                      {r.state && <span className={`cmdk-state${r.state === 'on' ? ' is-on' : ''}`}>{r.state}</span>}
                    </div>
                  </li>
                )
              })}
            </ul>
            <div className="cmdk-foot fine" aria-live="polite">
              {note || (
                <>
                  <kbd>↑</kbd> <kbd>↓</kbd> to move, <kbd>↵</kbd> to open, <kbd>?</kbd> for every shortcut
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** The top bar's way in, for people who do not know ⌘K. */
export function PaletteButton() {
  return (
    <button type="button" className="cmdk-btn" onClick={openPalette} aria-label="⌘K: command palette" title="Command palette (⌘K or Ctrl+K)">
      <Icon name="search" size={18} />
      <kbd>⌘K</kbd>
    </button>
  )
}
