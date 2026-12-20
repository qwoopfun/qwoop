/**
 * The design system's rules as code (D8), run by test/designAudit.test.ts on every CI run:
 *  - colours come from the :root tokens in app/globals.css: no hex written anywhere else in the CSS, and none in
 *    components except where a CSS variable cannot reach (canvas, OG images, chart libraries, the manifest);
 *  - the brand blue is a fill, never the colour of text (2.6:1 on the canvas);
 *  - flat: no backdrop-filter (glass), no text-shadow (glow);
 *  - every text token reads at WCAG AA (4.5:1) on every surface it sits on;
 *  - no copy that promises a price, a return or safety from loss.
 * Pure functions: the test feeds them the files.
 */

export interface Finding {
  readonly file: string
  readonly line: number
  readonly rule: 'hex' | 'brand-text' | 'glass' | 'glow' | 'copy'
  readonly text: string
}

/** Files where a colour has to be written out, and why. */
export const HEX_ALLOWED: Readonly<Record<string, string>> = {
  'app/layout.tsx': 'viewport themeColor: the browser chrome, outside the page CSS',
  'app/manifest.ts': 'PWA manifest colours',
  'app/about/page.tsx': "LinkedIn's own mark colour",
  'components/Chart.tsx': 'lightweight-charts draws on canvas and takes colour strings',
  'components/FundMarks.tsx': 'the partners’ logo marks',
  'components/PositionShare.tsx': 'the position card is drawn on a canvas',
  'components/StatsChart.tsx': 'SVG attributes, so the PNG export draws the same picture',
  'lib/og.tsx': 'OG images are rendered by next/og, without the page CSS',
  'lib/seal.ts': 'token seals are SVG fills computed from the asset id',
  'lib/format.ts': 'colour names a launch picks from (the token colour list)',
}

const HEX = /#[0-9a-fA-F]{3,8}\b/g
const BRAND_HEX = /#2d2df1|#3e3eff/i

/** The :root block's custom properties, `--name` to value. */
export function rootTokens(css: string): Record<string, string> {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  const out: Record<string, string> = {}
  for (const m of root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim()
  return out
}

const lum = (hex: string): number => {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h.slice(0, 6)
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** WCAG 2 contrast ratio between two hex colours. */
export function contrast(a: string, b: string): number {
  const x = lum(a)
  const y = lum(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** Text tokens, and the surfaces each one has to read on. */
export const TEXT_ON: Readonly<Record<string, readonly string[]>> = {
  '--tx': ['--bg', '--s1', '--s2', '--s3', '--brand-bg', '--up-bg', '--dn-bg', '--sky-bg', '--warn-bg', '--sel-bg'],
  '--tx2': ['--bg', '--s1', '--s2', '--s3', '--sel-bg'],
  '--mut': ['--bg', '--s1', '--s2', '--s3', '--sel-bg'],
  '--dim': ['--bg', '--s1', '--s2', '--s3', '--sel-bg'],
  '--link': ['--bg', '--s1', '--s2', '--s3', '--sel-bg'],
  '--up': ['--bg', '--s1', '--s2', '--s3', '--up-bg'],
  '--dn': ['--bg', '--s1', '--s2', '--s3', '--dn-bg'],
  '--sky': ['--bg', '--s1', '--s2', '--s3', '--sky-bg'],
  '--warn': ['--bg', '--s1', '--s2', '--s3', '--warn-bg'],
  '--on-fill': ['--brand', '--brand-h', '--dn-fill'],
  '--on-light': ['--up', '--warn'],
  '--burn': ['--bg', '--s1', '--s2', '--s3'],
  '--award': ['--bg', '--s1', '--s2', '--s3'],
  '--award-ink': ['--award', '--award-hi', '--award-lo'],
  '--brand-bg': ['--on-fill'],
}

/** Every text token / surface pair under 4.5:1. */
export function contrastFailures(tokens: Record<string, string>): string[] {
  const bad: string[] = []
  for (const [fg, surfaces] of Object.entries(TEXT_ON)) {
    for (const bg of surfaces) {
      const a = tokens[fg]
      const b = tokens[bg]
      if (!a || !b) {
        bad.push(`${fg} on ${bg}: token missing`)
        continue
      }
      const r = contrast(a, b)
      if (r < 4.5) bad.push(`${fg} on ${bg}: ${r.toFixed(2)}:1`)
    }
  }
  return bad
}

const lines = (text: string) => text.split(/\r?\n/)

/** The stylesheet: hex only inside :root (black in a mask is a shape, not a colour), flat, brand never on text. */
export function auditCss(file: string, css: string): Finding[] {
  const out: Finding[] = []
  let inRoot = false
  lines(css).forEach((raw, i) => {
    const line = raw.replace(/\/\*.*?\*\//g, '')
    if (/^:root\s*\{/.test(line)) inRoot = true
    if (inRoot) {
      if (/^\}/.test(line)) inRoot = false
      return
    }
    const masked = line.replace(/(-webkit-)?mask-image:[^;]+;/g, '')
    if (HEX.test(masked)) out.push({ file, line: i + 1, rule: 'hex', text: raw.trim() })
    HEX.lastIndex = 0
    if (/backdrop-filter\s*:/.test(line)) out.push({ file, line: i + 1, rule: 'glass', text: raw.trim() })
    if (/text-shadow\s*:/.test(line)) out.push({ file, line: i + 1, rule: 'glow', text: raw.trim() })
    for (const m of line.matchAll(/(?:^|[;{\s])color\s*:\s*([^;}]+)/g)) {
      if (/var\(--brand(-h)?\)/.test(m[1]!) || BRAND_HEX.test(m[1]!)) out.push({ file, line: i + 1, rule: 'brand-text', text: raw.trim() })
    }
  })
  return out
}

/** Copy that would read as a promise about money. Negations ("no price promises") are fine and not matched. */
export const FORBIDDEN_COPY: readonly RegExp[] = [
  /guaranteed\s+(profit|returns?|gains?|income)/i,
  /\brisk[- ]free\b/i,
  /\bto the moon\b/i,
  /\b\d{2,4}x\s+(gains?|returns?|potential)\b/i,
  /\bget rich\b/i,
  /\bcan(no|')?t lose\b/i,
  /\bpassive income\b/i,
  /\b(will|going to)\s+(pump|moon|10x|100x)\b/i,
  /\bprice\s+(will|is going to)\s+(rise|go up|grow)\b/i,
]

/** A component or page: hex only where allowed, brand never as a text colour, no forbidden copy. */
export function auditSource(file: string, text: string): Finding[] {
  const out: Finding[] = []
  const allowed = file in HEX_ALLOWED
  lines(text).forEach((raw, i) => {
    const code = raw.replace(/\/\/.*$/, '')
    if (!allowed && /['"`]#[0-9a-fA-F]{3,8}['"`]|fill="#|stroke="#/.test(code)) out.push({ file, line: i + 1, rule: 'hex', text: raw.trim() })
    if (/\bcolor\s*[:=]\s*\{?\s*['"`](#2d2df1|#3e3eff|var\(--brand(-h)?\))/i.test(code)) out.push({ file, line: i + 1, rule: 'brand-text', text: raw.trim() })
    for (const re of FORBIDDEN_COPY) if (re.test(raw)) out.push({ file, line: i + 1, rule: 'copy', text: raw.trim() })
  })
  return out
}
