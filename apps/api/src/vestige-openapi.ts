import {
  ALGORAND_NETWORK_ID,
  DEFAULT_LIMIT,
  DEFAULT_ORDER,
  FIELD_NOTES,
  INTERVAL_SPANS,
  KNOWN_LABELS,
  MAX_ASSET_IDS,
  MAX_CANDLES,
  MAX_LIMIT,
  MAX_OFFSET,
  NULL_FIELDS,
  ORDER_FIELDS,
  PROTOCOLS,
  UNSUPPORTED_LIST_FILTERS,
  USDC_ID,
} from './vestige.js'

/**
 * The OpenAPI 3.1 description of Qwoop's Vestige-compatible API (GET /openapi.json under its prefix),
 * written from the same constants the routes check, so a bound or a protocol changes in both at once.
 * The response shapes keep Vestige's v4 serializer names and fields (test/vestige.openapi.test.ts holds
 * them to Vestige's own schemas), so a client generated from Vestige's spec reads ours unchanged; the
 * types say where we send null (NULL_FIELDS) and which endpoints exist here (only these).
 */

type Json = Record<string, unknown>

// int64 on every integer: asset ids (3802719869), raw supplies and round numbers overflow int32 in generated clients
const int = { type: 'integer', format: 'int64' } as const
const num = { type: 'number' } as const
const str = { type: 'string' } as const
const orNull = (t: 'integer' | 'number' | 'string' | 'boolean') => (t === 'integer' ? { type: [t, 'null'], format: 'int64' } : { type: [t, 'null'] })
/** A field we always send as null: Vestige had it, we do not compute it (NULL_FIELDS says why). */
const alwaysNull = (t: 'integer' | 'number' | 'string', field: string, why = NULL_FIELDS[field]) => ({ ...orNull(t), description: `Always null here: ${why ?? 'not computed by this API'}.` })
const note = (s: Json, field: string): Json => (FIELD_NOTES[field] ? { ...s, description: FIELD_NOTES[field] } : s)
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
// no additionalProperties: false here: a field added later must not break a strict client (the test checks for extra fields itself)
const obj = (properties: Record<string, Json>): Json => ({ type: 'object', required: Object.keys(properties), properties })

const INTERVALS = [...INTERVAL_SPANS.keys()]

const SCHEMAS: Record<string, Json> = {
  NetworkSerializer: obj({
    id: int,
    name: str,
    stage: { type: 'string', enum: ['Mainnet', 'Testnet'] },
    block: { ...orNull('integer'), description: "The last round the Terminal's indexer has read." },
    network_block: alwaysNull('integer', 'network_block', "the chain's own round needs a node request and is not read here"),
    blocks_behind: alwaysNull('integer', 'blocks_behind', "the chain's own round needs a node request and is not read here"),
    cache_updated_at: { ...orNull('integer'), description: 'Unix seconds of that read.' },
    cache_seconds: int,
  }),
  AssetSerializer: obj({
    network_id: int,
    id: int,
    created_at: { ...orNull('integer'), description: 'Unix seconds of the launch for a Qwoop launch, the chain start for ALGO; null for other assets.' },
    updated_at: orNull('integer'),
    name: str,
    ticker: str,
    decimals: int,
    creator: { ...orNull('string'), description: 'An empty string for ALGO, as Vestige sent it.' },
    manager: orNull('string'),
    reserve: orNull('string'),
    clawback: orNull('string'),
    freeze: orNull('string'),
    url: orNull('string'),
    total_supply: { ...int, description: 'In base units, as the ASA holds it.' },
  }),
  AssetDetailSerializer: obj({
    rank: note(orNull('integer'), 'rank'),
    network_id: int,
    id: int,
    decimals: int,
    created_at: orNull('integer'),
    name: orNull('string'),
    ticker: orNull('string'),
    confidence: note(num, 'confidence'),
    price: { ...orNull('number'), description: 'Per whole token, in the denominating asset.' },
    price1h: orNull('number'),
    price1d: orNull('number'),
    price7d: orNull('number'),
    volume1h: num,
    volume1d: num,
    volume7d: num,
    swaps1h: int,
    swaps1d: int,
    swaps7d: int,
    views1h: alwaysNull('integer', 'views1h'),
    views1d: alwaysNull('integer', 'views1d'),
    total_lockup: note(orNull('number'), 'total_lockup'),
    total_supply: { ...orNull('number'), description: 'In whole tokens.' },
    circulating_supply: { ...orNull('number'), description: 'In whole tokens.' },
    burn_supply: orNull('number'),
    burn_lockup: alwaysNull('number', 'burn_lockup'),
    vault_supply: alwaysNull('number', 'vault_supply'),
    vault_lockup: alwaysNull('number', 'vault_lockup'),
    market_cap: orNull('number'),
    fully_diluted_market_cap: orNull('number'),
    tvl: note(orNull('number'), 'tvl'),
    labels: { type: 'array', items: int, description: `${FIELD_NOTES.labels}. More may be added.` },
    image: orNull('string'),
    description: alwaysNull('string', 'description'),
    replies: alwaysNull('integer', 'replies'),
    last_reply_at: alwaysNull('integer', 'last_reply_at'),
    bond_progress: note(orNull('number'), 'bond_progress'),
  }),
  PaginatedResponse_AssetDetailSerializer_NoneType_: obj({
    count: { ...int, description: 'Every asset that matches, over all pages.' },
    results: { type: 'array', items: ref('AssetDetailSerializer') },
    extra: { type: 'null' },
    limit: int,
    offset: int,
    order_by: { type: 'string', enum: [...ORDER_FIELDS] },
    order_dir: { type: 'string', enum: ['asc', 'desc'] },
  }),
  AssetPriceSerializer: obj({
    network_id: int,
    asset_id: int,
    denominating_asset_id: { ...int, description: `0 (ALGO) or ${USDC_ID} (USDC).` },
    price: { ...num, description: FIELD_NOTES['price (an id we do not price)'] },
    confidence: note(num, 'confidence'),
    total_lockup: note(num, 'total_lockup'),
  }),
  AssetCandleSerializer: obj({
    network_id: int,
    asset_id: int,
    interval: int,
    denominating_asset_id: { ...int, description: `0 (ALGO) or ${USDC_ID} (USDC).` },
    timestamp: { ...int, description: 'Unix seconds of the bucket start, aligned on the Unix epoch.' },
    open: num,
    high: num,
    low: num,
    close: num,
    volume: { ...orNull('number'), description: 'In the denominating asset with volume_in_denominating_asset=true; otherwise in the token, which only ALGO has (null for other tokens).' },
    confidence: note(num, 'confidence (candles)'),
  }),
  ProtocolSerializer: obj({
    id: { ...int, description: `Today ${PROTOCOLS.map((p) => `${p.id} ${p.name}`).join(', ')}; more may be added.` },
    active: { type: 'boolean' },
    name: str,
    type: int,
    version: str,
    url: str,
    tvl: { ...num, description: 'In ALGO: both sides of every pool of the protocol; the ALGO held for Qwoop curves.' },
  }),
  ValidationIssue: obj({
    loc: { type: 'array', items: { oneOf: [str, int] } },
    msg: str,
    type: str,
  }),
  ValidationError: obj({ error: { type: 'string', enum: ['invalid_request'] }, detail: { type: 'array', items: ref('ValidationIssue') } }),
  Error: { type: 'object', required: ['detail'], properties: { detail: { description: 'A message, or the list of issues on a 422.' }, error: str, message: str } },
}

const q = (name: string, schema: Json, description: string, required = false): Json => ({ name, in: 'query', required, schema, description })
const path = (name: string, description: string, schema: Json = { ...int, minimum: 0 }): Json => ({ name, in: 'path', required: true, schema, description })

const NETWORK = q('network_id', { ...int, enum: [ALGORAND_NETWORK_ID] }, 'Only 0 (Algorand mainnet); any other is refused.')
const DENOMINATING = q('denominating_asset_id', { ...int, enum: [0, USDC_ID], default: 0 }, `0 (ALGO) or ${USDC_ID} (USDC, at the USD rate of the deepest USDC pool).`)
const ASSET_IDS = (required: boolean) =>
  q('asset_ids', { type: 'string', pattern: '^\\d{1,19}(,\\d{1,19})*$' }, `Asset ids separated by commas, at most ${MAX_ASSET_IDS} (406 above that); 0 is ALGO.`, required)
const PAGE = [
  q('limit', { ...int, minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }, 'Page size.'),
  q('offset', { ...int, minimum: 0, maximum: MAX_OFFSET, default: 0 }, 'Rows to skip.'),
  q('order_by', { type: 'string', enum: [...ORDER_FIELDS], default: DEFAULT_ORDER }, 'Nulls sort last in both directions, then by id.'),
  q('order_dir', { type: 'string', enum: ['asc', 'desc'], default: 'desc' }, 'Sort direction.'),
  q('protocol_id', { ...int, enum: PROTOCOLS.map((p) => p.id) }, `Only assets priced on that protocol: ${PROTOCOLS.map((p) => `${p.id} ${p.name}`).join(', ')}.`),
  q('include_labels', { type: 'string' }, `Label ids separated by commas: only ${KNOWN_LABELS.join(' and ')} are given here.`),
  q('exclude_labels', { type: 'string' }, `Label ids separated by commas: only ${KNOWN_LABELS.join(' and ')} are given here.`),
  DENOMINATING,
]
const RANGE = (field: string, what: string) => [q(`${field}__gt`, num, `${what} above this.`), q(`${field}__lt`, num, `${what} below this.`)]

const json = (schema: Json, description: string): Json => ({ description, content: { 'application/json': { schema } } })
const ERRORS: Record<string, Json> = {
  '422': json(ref('ValidationError'), 'A parameter is missing, malformed or not supported here.'),
  '429': { ...json(ref('Error'), 'Over the per-client limit; retry-after says when.'), headers: { 'retry-after': { schema: int } } },
  '503': { ...json(ref('Error'), 'Busy, or the USD rate is not available: retry after a few seconds.'), headers: { 'retry-after': { schema: int } } },
}
const op = (operationId: string, summary: string, parameters: Json[], ok: Json, extra: Record<string, Json> = {}): Json => ({
  get: { operationId, summary, parameters, responses: { '200': ok, ...ERRORS, ...extra } },
})
const list = (name: string): Json => ({ type: 'array', items: ref(name) })

export function vestigeOpenApi(o: { servers: string[]; ratePerMinute: number; heavyPerMinute: number }): Json {
  return {
    openapi: '3.1.0',
    info: {
      title: "Qwoop's Vestige-compatible API",
      version: '4.0.0-qwoop',
      summary: 'Read-only prices, candles and token lists for Algorand, in the shape of Vestige v4.',
      description: [
        "The subset of Vestige's v4 read API that Qwoop serves from its own indexer (Tinyman v2, Pact weighted pools and Qwoop curves). No key, the same answer for everyone, no cookies.",
        `Limits: ${o.ratePerMinute} requests a minute per client, of which ${o.heavyPerMinute} to candles and search. Every answer carries x-qwoop-last-round and x-qwoop-data-age-seconds.`,
        "Fields Vestige filled and this API sends as null, and why, are listed under null_fields at the base URL; what a filled field means here, under field_notes. Any other Vestige path answers 404 with the list of supported ones.",
        'Docs: https://qwoop.fun/docs/vestige',
      ].join('\n\n'),
      contact: { name: 'Qwoop', url: 'https://qwoop.fun/docs/vestige' },
    },
    servers: o.servers.map((url) => ({ url })),
    paths: {
      '/networks': op('networks', 'The network served (Algorand mainnet) and how fresh the data is.', [], json(list('NetworkSerializer'), 'One network.')),
      '/networks/{network_id}': op('network', 'One network: only 0.', [path('network_id', 'Only 0.', { ...int, enum: [ALGORAND_NETWORK_ID] })], json(ref('NetworkSerializer'), 'The network.'), { '404': json(ref('Error'), 'Not network 0.') }),
      '/protocols': op('protocols', 'The DEXes indexed, with their TVL in ALGO.', [NETWORK], json(list('ProtocolSerializer'), 'Every protocol here.')),
      '/protocols/{protocol_id}': op('protocol', 'One indexed DEX.', [NETWORK, path('protocol_id', PROTOCOLS.map((p) => `${p.id} ${p.name}`).join(', '), { ...int, enum: PROTOCOLS.map((p) => p.id) })], json(ref('ProtocolSerializer'), 'The protocol.'), {
        '404': json(ref('Error'), 'A protocol not indexed here.'),
      }),
      '/assets': op('assets', "The ASA parameters of the ids asked (ids this API does not know are left out).", [NETWORK, ASSET_IDS(true)], json(list('AssetSerializer'), 'In the order asked.'), {
        '406': json(ref('Error'), 'Too many asset ids.'),
      }),
      '/assets/price': op('assetsPrice', 'One price row per id asked, in the order asked.', [NETWORK, ASSET_IDS(true), DENOMINATING], json(list('AssetPriceSerializer'), 'An id not priced here is 0 with confidence 0.'), {
        '406': json(ref('Error'), 'Too many asset ids.'),
      }),
      '/assets/list': op(
        'assetsList',
        'A page of the assets indexed, filtered and sorted.',
        [
          NETWORK,
          ASSET_IDS(false),
          q('extended', { type: 'boolean' }, 'Accepted; the rows are the same either way.'),
          ...RANGE('tvl', 'TVL'),
          ...RANGE('volume1d', '24 h volume'),
          ...RANGE('market_cap', 'Market cap'),
          ...RANGE('fully_diluted_market_cap', 'Fully diluted market cap'),
          ...RANGE('rank', 'Rank'),
          ...PAGE,
        ],
        json(ref('PaginatedResponse_AssetDetailSerializer_NoneType_'), `A page. Refused filters (422): ${UNSUPPORTED_LIST_FILTERS.join(', ')}.`),
      ),
      '/assets/search': op(
        'assetsSearch',
        'Assets whose name or ticker contains the words, or whose id is the number.',
        [NETWORK, q('query', { type: 'string', minLength: 1, maxLength: 64 }, 'Words or an asset id.', true), ...PAGE],
        json(ref('PaginatedResponse_AssetDetailSerializer_NoneType_'), 'A page.'),
      ),
      '/assets/{asset_id}/candles': op(
        'assetCandles',
        'Price candles of one asset (0 is ALGO), oldest first.',
        [
          NETWORK,
          path('asset_id', 'The asset id; 0 is ALGO.'),
          q('interval', { ...int, minimum: 1 }, `Seconds: ${INTERVALS.join(', ')}, or a multiple of one of them that it divides (1800, 604800, ...).`, true),
          q('start', { ...int, minimum: 0 }, 'Unix seconds.', true),
          q('end', { ...int, minimum: 0 }, 'Unix seconds; default now. At most ' + MAX_CANDLES + ' candles per request.'),
          DENOMINATING,
          q('volume_in_denominating_asset', { type: 'boolean', default: false }, 'Volume in the denominating asset instead of the token.'),
        ],
        json(list('AssetCandleSerializer'), 'The candles in the range.'),
      ),
      '/ping': op('ping', 'Up.', [], json({ type: 'object' }, 'An empty object.')),
    },
    components: { schemas: SCHEMAS },
  }
}
