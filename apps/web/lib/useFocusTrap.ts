'use client'

import { type RefObject, useEffect, useRef } from 'react'

/** What Tab can land on inside a dialog. */
const TABBABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/** The visible, focusable elements of a container, in tab order. */
export function tabbables(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => !el.closest('[hidden], [inert], [aria-hidden="true"]') && el.getClientRects().length > 0)
}

/**
 * Where Tab (or Shift+Tab) goes from position `at` in a list of `count` focusable elements: the
 * other end at the edges, the first (or last) one when focus is not in the list (`at` = -1), and
 * null when the browser's own move is fine.
 */
export function trapTarget(count: number, at: number, back: boolean): number | null {
  if (count === 0) return null
  if (at < 0) return back ? count - 1 : 0
  if (back && at === 0) return count - 1
  if (!back && at === count - 1) return 0
  return null
}

/** Where an arrow key goes in a menu: down and up wrap around, Home and End jump. */
export function arrowTarget(count: number, at: number, key: string): number | null {
  if (count === 0) return null
  if (key === 'ArrowDown') return at < 0 || at === count - 1 ? 0 : at + 1
  if (key === 'ArrowUp') return at <= 0 ? count - 1 : at - 1
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}

interface Options<T extends HTMLElement> {
  /** The element to trap in, when the caller already holds a ref to it (a <dialog> it opens itself). */
  readonly ref?: RefObject<T | null>
  /** Called on Escape while focus is inside (or nowhere). Leave out when the element handles it (a native modal <dialog>). */
  readonly onEscape?: () => void
  /** A selector for the element that gets focus first; by default the first focusable one. */
  readonly initial?: string
  /** Arrow keys, Home and End move between the items (menus). */
  readonly arrows?: boolean
}

/**
 * Keeps keyboard focus inside a dialog, popover or menu while `active`: focus moves in when it
 * opens, Tab and Shift+Tab cycle through its controls, Escape closes it, and focus goes back to
 * whatever opened it when it closes (unless the user already moved focus somewhere else).
 * Focus that sits outside the container (a wallet's own pop-up, say) is left alone.
 */
export function useFocusTrap<T extends HTMLElement>(active: boolean, options: Options<T> = {}): RefObject<T | null> {
  const own = useRef<T | null>(null)
  const ref = options.ref ?? own
  const opts = useRef(options)
  useEffect(() => {
    opts.current = options
  })

  useEffect(() => {
    if (!active) return
    const box = ref.current
    if (!box) return
    // what had focus before (a caller that already moved focus inside returns it itself)
    const opener = document.activeElement instanceof HTMLElement && !box.contains(document.activeElement) ? document.activeElement : null
    const first = (opts.current.initial ? box.querySelector<HTMLElement>(opts.current.initial) : null) ?? tabbables(box)[0] ?? box
    if (first === box && !box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1')
    first.focus()

    const inside = () => {
      const a = document.activeElement
      return a === null || a === document.body || box.contains(a)
    }
    const onKey = (e: KeyboardEvent) => {
      if (!inside()) return
      if (e.key === 'Escape' && opts.current.onEscape) {
        e.preventDefault()
        opts.current.onEscape()
        return
      }
      const list = tabbables(box)
      const at = list.indexOf(document.activeElement as HTMLElement)
      const to = e.key === 'Tab' ? trapTarget(list.length, at, e.shiftKey) : opts.current.arrows ? arrowTarget(list.length, at, e.key) : null
      if (to === null) return
      e.preventDefault()
      list[to]?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      // back to the opener, unless the user clicked or tabbed to something else meanwhile
      const a = document.activeElement
      const lost = a === null || a === document.body || box.contains(a)
      if (opener?.isConnected && lost) opener.focus()
    }
    // the ref object never changes for a mounted caller
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  return ref
}
