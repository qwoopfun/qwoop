import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { auditCss, auditSource, contrast, contrastFailures, rootTokens } from '../lib/designAudit'

const ROOT = join(__dirname, '..')
const CSS = readFileSync(join(ROOT, 'app/globals.css'), 'utf8')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(tsx?|css)$/.test(n) ? [p] : []
  })
}

describe('design audit: the rules', () => {
  it('computes WCAG contrast', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 0)
    expect(contrast('#2d2df1', '#000d1a')).toBeLessThan(3)
  })

  it('finds a hex outside :root, glass, glow and brand text, and leaves masks alone', () => {
    const css = ':root {\n  --a: #fff;\n}\n.x { color: #123456; }\n.y { backdrop-filter: blur(2px); }\n.z { text-shadow: 0 0 4px red; }\n.w { color: var(--brand); }\n.m { mask-image: linear-gradient(#000, transparent); }\n.ok { background: var(--brand); color: var(--on-fill); }'
    expect(auditCss('t.css', css).map((f) => f.rule)).toEqual(['hex', 'glass', 'glow', 'brand-text'])
  })

  it('finds a hex in a component unless the file is allowed, brand text, and money promises', () => {
    expect(auditSource('components/X.tsx', "<b style={{ color: '#2d2df1' }} />").map((f) => f.rule)).toEqual(['hex', 'brand-text'])
    expect(auditSource('lib/og.tsx', "background: '#000d1a'")).toEqual([])
    expect(auditSource('components/X.tsx', '<p>Guaranteed returns, risk-free</p>').map((f) => f.rule)).toEqual(['copy', 'copy'])
    expect(auditSource('components/X.tsx', '<p>No price promises, no &quot;guaranteed&quot;, not investment advice.</p>')).toEqual([])
  })
})

describe('design audit: the code as it is', () => {
  it('every text token reads at AA on every surface it sits on', () => {
    expect(contrastFailures(rootTokens(CSS))).toEqual([])
  })

  it('the stylesheets keep to the tokens, flat, brand only as a fill', () => {
    const sheets = walk(join(ROOT, 'app')).filter((f) => f.endsWith('.css'))
    expect(sheets.length).toBeGreaterThan(1)
    expect(sheets.flatMap((f) => auditCss(relative(ROOT, f).replace(/\\/g, '/'), readFileSync(f, 'utf8')))).toEqual([])
  })

  it('components, pages and lib keep to the tokens and the copy policy', () => {
    const files = ['app', 'components', 'lib'].flatMap((d) => walk(join(ROOT, d))).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
    const found = files.flatMap((f) => auditSource(relative(ROOT, f).replace(/\\/g, '/'), readFileSync(f, 'utf8')))
    // the audit's own rule list names the phrases it forbids
    expect(found.filter((f) => f.file !== 'lib/designAudit.ts')).toEqual([])
  })
})
