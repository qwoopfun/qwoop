import { createHash } from 'node:crypto'
import v1Spec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import v2Spec from '@qwoop/contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.arc56.json' with { type: 'json' }
import type algosdk from 'algosdk'

/**
 * The QwoopFactory versions this build can serve. The contracts are immutable, so a new version is
 * deployed next to the old ones, which keep trading; every configured factory is served through the
 * ARC-56 of the version it runs. A factory's version is never configured: it is found by comparing
 * its approval program on chain with each artifact, byte for byte (versions can share selectors
 * while an argument means something else, so the interface alone proves nothing).
 *
 *   1.1  qwoop-factory/1.1 (mainnet app 3802288143, where $QWOOP lives): a Window share is the
 *        holder's balance as soon as it is claimed.
 *   2    qwoop-factory/2: a Window share vests (packages/curve windowVested), 25% when the Window
 *        settles and the rest linearly over 48 h; its deposit box is bigger (depositBoxMbr), and a
 *        deposit never turns into the balance box.
 */
export type FactoryVersion = '1.1' | '2'

export interface FactoryKind {
  readonly version: FactoryVersion
  /** The ARC-56 the factory is called through (methods, error messages by pc). */
  readonly spec: object
  /** byteCode.approval of that artifact, base64. */
  readonly approvalBase64: string
  /** Window shares vest (qwoop-factory/2). */
  readonly vesting: boolean
}

export const FACTORY_KINDS: readonly FactoryKind[] = [
  { version: '1.1', spec: v1Spec, approvalBase64: v1Spec.byteCode.approval, vesting: false },
  { version: '2', spec: v2Spec, approvalBase64: v2Spec.byteCode.approval, vesting: true },
]

export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** The version whose artifact has exactly this approval program, or null when none has. */
export function factoryKindOf(approval: Uint8Array, known: readonly FactoryKind[] = FACTORY_KINDS): FactoryKind | null {
  const h = sha256Hex(approval)
  return known.find((k) => sha256Hex(Buffer.from(k.approvalBase64, 'base64')) === h) ?? null
}

/** The kind of a version this build knows. */
export function factoryKind(v: FactoryVersion): FactoryKind {
  const k = FACTORY_KINDS.find((x) => x.version === v)
  if (k === undefined) throw new Error(`unknown factory version ${v}`)
  return k
}

/** The versions of the configured factories, by app id (what the startup checks found on chain). */
export type FactoryVersions = ReadonlyMap<bigint, FactoryVersion>

/**
 * The kind of each served factory: from `versions` (the startup checks) when it is there, else read
 * from the chain once and kept. A factory whose code no artifact matches is an error, never a guess.
 */
export function factoryKinds(algod: Pick<algosdk.Algodv2, 'getApplicationByID'>, versions?: FactoryVersions): (factory: bigint) => Promise<FactoryKind> {
  const found = new Map<bigint, Promise<FactoryKind>>()
  return (factory) => {
    const v = versions?.get(factory)
    if (v !== undefined) return Promise.resolve(factoryKind(v))
    let p = found.get(factory)
    if (p === undefined) {
      p = algod
        .getApplicationByID(factory)
        .do()
        .then((a) => {
          const approval = a.params?.approvalProgram
          const kind = approval === undefined ? null : factoryKindOf(approval)
          if (kind === null) throw new Error(`factory ${factory} runs other code than this build's artifacts`)
          return kind
        })
      // a failed read (the node, not the code) is tried again next time
      p.catch(() => found.delete(factory))
      found.set(factory, p)
    }
    return p
  }
}
