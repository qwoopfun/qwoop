'use client'

import { type MouseEvent, useEffect, useId, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { tick } from '@/lib/haptics'
import {
  AUTO_SLIPPAGE_BPS,
  DEFAULT_BUY,
  DEFAULT_SELL,
  MAX_BUY_PRESET,
  MAX_SLIPPAGE,
  MIN_SLIPPAGE,
  type SwapSettings,
  sameSettings,
  validBuyPreset,
  validSellPreset,
  validSlippage,
} from '@/lib/useSwapSettings'

type Side = 'buy' | 'sell'

/** Top of the trade box: Buy / Sell tabs (or a title in the Window) and the gear that opens the settings. */
export function TradeHead({
  side,
  onSide,
  title,
  disabled,
  settings,
  onSave,
}: {
  readonly side: Side
  readonly onSide: ((s: Side) => void) | null
  /** While a trade is being signed: the side cannot change under it. */
  readonly disabled?: boolean
  /** Shown instead of the tabs when there is only one action (the Window deposit). */
  readonly title?: string
  readonly settings: SwapSettings
  readonly onSave: (s: SwapSettings) => void
}) {
  const [open, setOpen] = useState(false)
  const gear = useRef<HTMLButtonElement>(null)
  return (
    <div className="swap-head">
      {onSide ? (
        <div className="swap-tabs" role="group" aria-label="Buy or sell">
          <button type="button" disabled={disabled} aria-pressed={side === 'buy'} className={side === 'buy' ? 'on buy' : ''} onClick={() => {
            tick()
            onSide('buy')
          }}>
            Buy
          </button>
          <button type="button" disabled={disabled} aria-pressed={side === 'sell'} className={side === 'sell' ? 'on sell' : ''} onClick={() => {
            tick()
            onSide('sell')
          }}>
            Sell
          </button>
        </div>
      ) : (
        <span className="swap-title">{title}</span>
      )}
      <button ref={gear} type="button" className="swap-gear" aria-label="Swap settings" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <GearIcon />
      </button>
      {open && (
        <SwapSettingsDialog
          settings={settings}
          onSave={onSave}
          onClose={() => {
            setOpen(false)
            gear.current?.focus()
          }}
        />
      )}
    </div>
  )
}

/** Four equal chips under the amount field. */
export function PresetRow({
  values,
  kind,
  active,
  disabled,
  onPick,
}: {
  readonly values: readonly number[]
  readonly kind: 'algo' | 'pct'
  /** The chip whose value is in the field right now, if any. */
  readonly active: number | null
  readonly disabled?: boolean
  readonly onPick: (v: number) => void
}) {
  return (
    <div className="preset-row" role="group" aria-label={kind === 'algo' ? 'Amount presets in ALGO' : 'Share of your balance'}>
      {values.map((v, i) => (
        <button key={i} type="button" disabled={disabled} aria-pressed={active === i} className={active === i ? 'on' : ''} onClick={() => {
            tick()
            onPick(v)
          }}>
          {kind === 'pct' ? `${v}%` : fmtPreset(v)}
        </button>
      ))}
    </div>
  )
}

const fmtPreset = (v: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 }).format(v)

const toDraft = (s: SwapSettings) => ({
  buy: s.buy.map(String),
  sell: s.sell.map(String),
  custom: s.slippagePct !== null,
  slippage: s.slippagePct === null ? '' : String(s.slippagePct),
})

const num = (v: string) => (v.trim() === '' ? NaN : Number(v))
const clean = (v: string) => v.replace(/[^0-9.]/g, '')

/** The settings card: buy presets, sell presets, slippage. A real modal dialog; Save only when something changed. */
function SwapSettingsDialog({ settings, onSave, onClose }: { readonly settings: SwapSettings; readonly onSave: (s: SwapSettings) => void; readonly onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const downOnBackdrop = useRef(false)
  const titleId = useId()
  const helpId = useId()
  const [draft, setDraft] = useState(() => toDraft(settings))
  const [help, setHelp] = useState(false)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (!d.open) d.showModal()
    // focus starts on Close: no keyboard pops up on a phone just for opening the card
    d.querySelector<HTMLElement>('.swap-x')?.focus()
    return () => {
      if (d.open) d.close()
    }
  }, [])
  // after showModal (above): Tab and Shift+Tab cycle inside; the dialog's own cancel event handles Escape
  useFocusTrap(true, { ref, initial: '.swap-x' })

  // the modal state ends before the parent moves focus back to the gear (an open modal makes the page inert)
  const close = () => {
    if (ref.current?.open) ref.current.close()
    onClose()
  }

  const buyOk = draft.buy.map((v) => validBuyPreset(num(v)))
  const sellOk = draft.sell.map((v) => validSellPreset(num(v)))
  const slipOk = !draft.custom || validSlippage(num(draft.slippage))
  const valid = buyOk.every(Boolean) && sellOk.every(Boolean) && slipOk
  const next: SwapSettings | null = valid
    ? { buy: draft.buy.map(Number), sell: draft.sell.map(Number), slippagePct: draft.custom ? Number(draft.slippage) : null }
    : null
  const changed = next !== null && !sameSettings(next, settings)
  const highSlip = draft.custom && slipOk && num(draft.slippage) > 5

  const setAt = (key: 'buy' | 'sell', i: number, v: string) => setDraft((d) => ({ ...d, [key]: d[key].map((x, j) => (j === i ? clean(v) : x)) }))

  // a click that starts and ends on the backdrop closes; a drag out of an input does not
  const onMouseDown = (e: MouseEvent<HTMLDialogElement>) => {
    downOnBackdrop.current = e.target === e.currentTarget
  }
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (downOnBackdrop.current && e.target === e.currentTarget) close()
    downOnBackdrop.current = false
  }

  return (
    <dialog
      ref={ref}
      className="swap-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onMouseDown={onMouseDown}
      onClick={onClick}
    >
      <div className="swap-card">
        <div className="swap-card-head">
          <h2 id={titleId}>Swap settings</h2>
          <button type="button" className="swap-x" aria-label="Close" onClick={close}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <section className="swap-sec">
          <div className="swap-sec-head">
            <h3>
              Buy presets <span className="unit">ALGO</span>
            </h3>
            <button type="button" className="linkish" onClick={() => setDraft((d) => ({ ...d, buy: DEFAULT_BUY.map(String) }))}>
              ↺ Reset
            </button>
          </div>
          <div className="preset-edit">
            {draft.buy.map((v, i) => (
              <label key={i} className={buyOk[i] ? '' : 'bad'}>
                <input inputMode="decimal" value={v} onChange={(e) => setAt('buy', i, e.target.value)} aria-label={`Buy preset ${i + 1}, ALGO`} aria-invalid={!buyOk[i]} />
              </label>
            ))}
          </div>
          {!buyOk.every(Boolean) && (
            <p className="fine dn" role="alert">
              Each buy preset is more than 0 and at most {fmtPreset(MAX_BUY_PRESET)} ALGO, with up to 6 decimals.
            </p>
          )}
        </section>

        <section className="swap-sec">
          <div className="swap-sec-head">
            <h3>
              Sell presets <span className="unit">% of balance</span>
            </h3>
            <button type="button" className="linkish" onClick={() => setDraft((d) => ({ ...d, sell: DEFAULT_SELL.map(String) }))}>
              ↺ Reset
            </button>
          </div>
          <div className="preset-edit">
            {draft.sell.map((v, i) => (
              <label key={i} className={sellOk[i] ? 'pct' : 'pct bad'}>
                <input inputMode="decimal" value={v} onChange={(e) => setAt('sell', i, e.target.value)} aria-label={`Sell preset ${i + 1}, percent of your balance`} aria-invalid={!sellOk[i]} />
                <span aria-hidden="true">%</span>
              </label>
            ))}
          </div>
          {!sellOk.every(Boolean) ? (
            <p className="fine dn" role="alert">
              Each sell preset is a share of your balance: more than 0 and at most 100%.
            </p>
          ) : (
            <p className="fine">A share of the tokens you can sell. 100% sells all of them.</p>
          )}
        </section>

        <section className="swap-sec">
          <div className="swap-sec-head">
            <h3>
              Slippage
              <button type="button" className="swap-info" aria-label="What is slippage?" aria-expanded={help} aria-controls={helpId} onClick={() => setHelp((h) => !h)}>
                i
              </button>
            </h3>
            <div className="seg2" role="group" aria-label="Slippage">
              <button type="button" aria-pressed={!draft.custom} className={!draft.custom ? 'on' : ''} onClick={() => setDraft((d) => ({ ...d, custom: false }))}>
                Auto
              </button>
              <button type="button" aria-pressed={draft.custom} className={draft.custom ? 'on' : ''} onClick={() => setDraft((d) => ({ ...d, custom: true, slippage: d.slippage || String(AUTO_SLIPPAGE_BPS / 100) }))}>
                Custom
              </button>
            </div>
          </div>
          {help && (
            <p id={helpId} className="fine">
              How far the price may move against you between the quote and the block. If it moves more, the trade fails and you keep your ALGO. Auto is {AUTO_SLIPPAGE_BPS / 100}%. Deposits in the Window have no slippage.
            </p>
          )}
          {draft.custom && (
            <label className={`slip-in${slipOk ? '' : ' bad'}`}>
              <span className="fine">Max slippage</span>
              <span className="slip-row">
                <input inputMode="decimal" value={draft.slippage} onChange={(e) => setDraft((d) => ({ ...d, slippage: clean(e.target.value) }))} aria-label="Max slippage, percent" aria-invalid={!slipOk} />
                <span aria-hidden="true">%</span>
              </span>
            </label>
          )}
          {!slipOk && (
            <p className="fine dn" role="alert">
              Slippage goes from {MIN_SLIPPAGE}% to {MAX_SLIPPAGE}%.
            </p>
          )}
          {highSlip && <p className="fine warn">High slippage: the trade can fill at a much worse price.</p>}
        </section>

        <button
          type="button"
          className="btn btn-brand wide"
          disabled={!changed}
          onClick={() => {
            if (next) onSave(next)
            close()
          }}
        >
          Save
        </button>
      </div>
    </dialog>
  )
}

function GearIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}
