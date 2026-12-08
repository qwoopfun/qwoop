/**
 * Theses ride in the note of the transaction that logs the buy, the deposit or the launch, so the
 * chain proves the position behind each one.
 * Format (ARC-2): `qwoop/v1:j{"k":"buy","b":"why I bought"}`.
 */

import { textProblem } from './moderate.js'

export const THESIS_PREFIX = 'qwoop/v1:j'
export const THESIS_MAX_CHARS = 280

export type ThesisKind = 'launch' | 'window' | 'buy' | 'exit'

/** Invitations to private groups are where shilling lives; they never make it into the index. */
const BLOCKED = [/t\.me\//i, /telegram\.me\//i, /discord\.gg\//i, /discord(app)?\.com\/invite/i, /chat\.whatsapp\.com/i]

export interface ParsedThesis {
  kind: ThesisKind
  body: string
}

/** Returns the thesis in a note, or null if there is none or it breaks the rules. Never throws. */
export function parseThesis(note: Uint8Array): ParsedThesis | null {
  if (note.length <= THESIS_PREFIX.length || note.length > 1024) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(note)
  } catch {
    return null
  }
  if (!text.startsWith(THESIS_PREFIX)) return null
  let json: unknown
  try {
    json = JSON.parse(text.slice(THESIS_PREFIX.length))
  } catch {
    return null
  }
  if (typeof json !== 'object' || json === null) return null
  const { k, b } = json as { k?: unknown; b?: unknown }
  if (k !== 'launch' && k !== 'window' && k !== 'buy' && k !== 'exit') return null
  if (typeof b !== 'string') return null
  // control characters out, whitespace collapsed, length in characters (not bytes)
  const body = b.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim()
  if (body.length === 0 || [...body].length > THESIS_MAX_CHARS) return null
  if (BLOCKED.some((re) => re.test(body))) return null
  // slurs, insults, bare links and empty text never make it into the index either (8 Dec)
  if (textProblem(body) !== null) return null
  return { kind: k, body }
}

/** Builds the note a client puts on the transaction (used by the web app and the tests). */
export function thesisNote(kind: ThesisKind, body: string): Uint8Array {
  return new TextEncoder().encode(THESIS_PREFIX + JSON.stringify({ k: kind, b: body }))
}
