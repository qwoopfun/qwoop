import { useReducer } from 'react'
import { MIN_LIMIT_PRICE, type OrderSide, parsePrice, plainPrice, priceTooLong } from './orders'

/**
 * The limit order being written on a Terminal token page, shared by the order form (components/
 * LimitOrders.tsx) and the chart (components/Chart.tsx): the side, the price as typed (ALGO per whole
 * token, the text of the price field) and the wallet's open orders on the token. The form and the
 * chart both write the same text, so the line on the chart and the field always show one price.
 */
export interface LimitDraft {
  /** The Limit tab is open: the chart draws the line. */
  readonly active: boolean
  readonly side: OrderSide
  /** The price field's text, ALGO per whole token. */
  readonly price: string
  /** The wallet's open orders on this token, drawn as thin lines that do not move. */
  readonly orders: readonly LimitOrderLine[]
  /** The pool's price as the order form read it (ALGO per whole token): a drag past it turns the side. */
  readonly market: number | null
}

export interface LimitOrderLine {
  readonly id: string
  readonly side: OrderSide
  /** ALGO per whole token. */
  readonly price: number
}

export type LimitAction =
  | { readonly type: 'mode'; readonly active: boolean }
  | { readonly type: 'side'; readonly side: OrderSide }
  /** Typed in the price field (cleaned like the field cleans it). */
  | { readonly type: 'type'; readonly text: string }
  /** The line was dragged (or the chart clicked) to this price, ALGO per whole token. */
  | { readonly type: 'drag'; readonly price: number }
  /** A preset: the market price moved by pct percent. */
  | { readonly type: 'preset'; readonly market: number; readonly pct: number }
  | { readonly type: 'orders'; readonly orders: readonly LimitOrderLine[] }
  | { readonly type: 'market'; readonly market: number | null }

export const EMPTY_DRAFT: LimitDraft = { active: false, side: 'buy', price: '', orders: [], market: null }

/** What the price field keeps of a typed text: digits and one kind of decimal point (a comma becomes a dot). */
export const cleanPriceText = (v: string): string => v.replace(',', '.').replace(/[^0-9.]/g, '')

/** The price a preset button sets: the market price moved by pct percent, as the field shows it. */
export const presetPrice = (market: number, pct: number): string => plainPrice(market * (1 + pct / 100))

export function limitReducer(s: LimitDraft, a: LimitAction): LimitDraft {
  switch (a.type) {
    case 'mode':
      return s.active === a.active ? s : { ...s, active: a.active }
    case 'side':
      return s.side === a.side ? s : { ...s, side: a.side }
    case 'type': {
      const price = cleanPriceText(a.text)
      return price === s.price ? s : { ...s, price }
    }
    case 'drag': {
      const price = plainPrice(a.price)
      // a drag below the smallest price the form works with leaves the field as it was
      if (price === '') return s
      // on the chart the line says the side: above the pool's price a limit sell, below it a limit buy
      // (typing keeps the side, so a buy typed above the market stays a buy that fills now)
      const side = sideAt(a.price, s.market) ?? s.side
      return price === s.price && side === s.side ? s : { ...s, price, side }
    }
    case 'preset': {
      const price = presetPrice(a.market, a.pct)
      return price === '' || price === s.price ? s : { ...s, price }
    }
    case 'orders':
      return sameOrders(s.orders, a.orders) ? s : { ...s, orders: a.orders }
    case 'market':
      return s.market === a.market ? s : { ...s, market: a.market }
  }
}

/** The side a line dragged to this price stands for: sell above the pool's price, buy below it; null without a price to compare. */
export const sideAt = (price: number, market: number | null): OrderSide | null =>
  market === null || !(market > 0) || !(price > 0) || price === market ? null : price > market ? 'sell' : 'buy'

const sameOrders = (a: readonly LimitOrderLine[], b: readonly LimitOrderLine[]) =>
  a.length === b.length && a.every((o, i) => o.id === b[i]!.id && o.side === b[i]!.side && o.price === b[i]!.price)

/** The order form's and the chart's shared draft (one per token page). */
export function useLimitDraft() {
  const [draft, dispatch] = useReducer(limitReducer, EMPTY_DRAFT)
  return { draft, dispatch }
}
export type LimitDraftApi = ReturnType<typeof useLimitDraft>

/**
 * The price the line is drawn at: the price field read exactly as the order reads it (parsePrice), so
 * the line never sits at a price the order would not use; null when the field holds no valid price.
 */
export function draftLinePrice(text: string): number | null {
  if (priceTooLong(text)) return null
  const p = parsePrice(text)
  return p === null ? null : Number(p.num) / Number(p.den)
}

/**
 * The price axis as the chart maps it: display price to pixel row and back (lightweight-charts'
 * priceToCoordinate / coordinateToPrice on the series), the pane's height in pixels and the factor from
 * ALGO to the unit shown (1 in ALGO, USD per ALGO in dollars).
 */
export interface PriceAxis {
  readonly toY: (displayPrice: number) => number | null
  readonly toPrice: (y: number) => number | null
  readonly height: number
  readonly k: number
}

/** The pixel row of a price in ALGO on the chart, or null when the axis cannot place it. */
export function priceToY(priceAlgo: number, axis: PriceAxis): number | null {
  if (!(priceAlgo > 0) || !(axis.k > 0)) return null
  const y = axis.toY(priceAlgo * axis.k)
  return y === null || !Number.isFinite(y) ? null : y
}

/**
 * The ALGO price at a pixel row, snapped to the axis: rounded to the power of ten under the price one
 * pixel spans, so a drag lands on round numbers at the zoom shown (finer when zoomed in), then written
 * the way the price field writes it. The row is held inside the pane; null when the price there is
 * under MIN_LIMIT_PRICE (the bottom of a chart that reaches zero).
 */
export function yToPrice(y: number, axis: PriceAxis): { price: number; text: string } | null {
  if (!(axis.height > 1) || !(axis.k > 0) || !Number.isFinite(y)) return null
  const row = Math.min(axis.height - 1, Math.max(0, y))
  const at = axis.toPrice(row)
  const below = axis.toPrice(Math.min(axis.height - 1, row + 1))
  const above = axis.toPrice(Math.max(0, row - 1))
  if (at === null) return null
  const raw = at / axis.k
  const perPx = below !== null && above !== null ? Math.abs(above - below) / 2 / axis.k : 0
  const snapped = snapPrice(raw, perPx)
  const text = plainPrice(snapped)
  return text === '' ? null : { price: Number(text), text }
}

/** A price rounded to the power of ten under `step` (no rounding without a step). */
export function snapPrice(price: number, step: number): number {
  if (!(price >= MIN_LIMIT_PRICE) || !(step > 0) || !Number.isFinite(step)) return price
  const unit = 10 ** Math.floor(Math.log10(step))
  const snapped = Math.round(price / unit) * unit
  return snapped >= MIN_LIMIT_PRICE ? snapped : price
}
