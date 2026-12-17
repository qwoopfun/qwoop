import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Checks an answer of the Vestige-compatible API against Vestige's own v4 response schemas
 * (fixtures/vestige-v4-schemas.json, copied from their OpenAPI spec): exactly the schema's field
 * names, every required one present, and each value of the schema's type. A value may be null where
 * the schema allows it, or where `nullable` names the field (the ones we document as null).
 */

type Prop = { type?: string; anyOf?: { type?: string; $ref?: string }[]; items?: { $ref?: string; type?: string }; $ref?: string }
type Schema = { required?: string[]; properties: Record<string, Prop> }

const file = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'vestige-v4-schemas.json'), 'utf8')) as { schemas: Record<string, Schema> }
export const SCHEMAS = file.schemas

const typesOf = (p: Prop): string[] => (p.anyOf ? p.anyOf.map((a) => a.type ?? 'ref') : [p.type ?? 'ref'])

function okType(v: unknown, t: string): boolean {
  switch (t) {
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v)
    case 'number':
      return typeof v === 'number' && Number.isFinite(v)
    case 'string':
      return typeof v === 'string'
    case 'boolean':
      return typeof v === 'boolean'
    case 'array':
      return Array.isArray(v)
    case 'object':
      return typeof v === 'object' && v !== null && !Array.isArray(v)
    case 'null':
      return v === null
    default:
      return true
  }
}

/** The problems with `value` as an instance of `name` (empty: it matches). */
export function schemaProblems(name: string, value: unknown, nullable: readonly string[] = []): string[] {
  const s = SCHEMAS[name]
  if (s === undefined) return [`no schema ${name}`]
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${name}: not an object`]
  const v = value as Record<string, unknown>
  const out: string[] = []
  const want = Object.keys(s.properties)
  for (const k of Object.keys(v)) if (!want.includes(k)) out.push(`${name}: extra field ${k}`)
  for (const k of s.required ?? []) if (!(k in v)) out.push(`${name}: missing ${k}`)
  for (const [k, p] of Object.entries(s.properties)) {
    if (!(k in v)) continue
    const x = v[k]
    if (x === null && nullable.includes(k)) continue
    const types = typesOf(p)
    if (!types.some((t) => okType(x, t))) out.push(`${name}.${k}: ${JSON.stringify(x)} is not ${types.join(' | ')}`)
    if (p.type === 'array' && Array.isArray(x) && p.items?.type) for (const it of x) if (!okType(it, p.items.type)) out.push(`${name}.${k}[]: ${JSON.stringify(it)} is not ${p.items.type}`)
  }
  return out
}

/** The AssetDetailSerializer fields we send as null for some or all tokens (src/vestige.ts NULL_FIELDS). */
export const DETAIL_NULLABLE = [
  'rank', 'confidence', 'views1h', 'views1d', 'total_lockup', 'burn_lockup', 'vault_supply', 'vault_lockup', 'created_at', 'burn_supply',
  // unknown for a token whose pool has no price yet, or whose reserve balance is unread
  'price', 'price1h', 'price1d', 'price7d', 'market_cap', 'fully_diluted_market_cap', 'circulating_supply', 'total_supply', 'tvl',
] as const
export const ASSET_NULLABLE = ['created_at', 'creator'] as const
export const PRICE_NULLABLE = ['confidence', 'total_lockup'] as const
export const CANDLE_NULLABLE = ['confidence', 'volume'] as const
export const NETWORK_NULLABLE = ['block', 'network_block', 'blocks_behind', 'cache_updated_at'] as const
