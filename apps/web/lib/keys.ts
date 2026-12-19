/**
 * When a page-wide shortcut must stay quiet (D8, after Neon's review): while the person types, composes text,
 * holds a modifier, or has a dialog open other than `own` (the one handling the key). A dialog is anything on
 * screen with role="dialog", aria-modal="true" or an open <dialog>.
 */
export function typingIn(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))
}

export function otherDialogOpen(own?: Element | null): boolean {
  if (typeof document === 'undefined') return false
  for (const el of document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]')) {
    if (own && (el === own || own.contains(el) || el.contains(own))) continue
    if (el.getClientRects().length > 0) return true
  }
  return false
}

export function shortcutQuiet(e: KeyboardEvent, own?: Element | null): boolean {
  return e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || typingIn(e.target) || otherDialogOpen(own)
}
