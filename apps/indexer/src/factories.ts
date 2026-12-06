import v1Spec from '@qwoop/contracts/artifacts/qwoop_factory/QwoopFactory.arc56.json' with { type: 'json' }
import v2Spec from '@qwoop/contracts/artifacts/qwoop_factory_v2/QwoopFactoryV2.arc56.json' with { type: 'json' }

/**
 * The QwoopFactory versions this build can serve (the same table as apps/api/src/factories.ts).
 * The contracts are immutable: a new version is deployed next to the old ones, which keep trading.
 * A factory's version is never configured: the startup checks find it by comparing the factory's
 * approval program on chain with each artifact, byte for byte, and refuse to start on a factory
 * that matches none. The keeper and the cashback job then call each factory through its own ARC-56.
 *
 *   1.1  qwoop-factory/1.1 (mainnet app 3802288143, where $QWOOP lives)
 *   2    qwoop-factory/2: Window shares vest, 25% at the settlement and the rest over 48 h. Its events
 *        are decoded from the same table (packages/market FACTORY_EVENT_SPECS: TokensClaimedVested
 *        and WindowUnlocked are its own, every other event keeps its signature).
 */
export type FactoryVersion = '1.1' | '2'

export interface FactoryKind {
  readonly version: FactoryVersion
  /** The ARC-56 the factory is called through. */
  readonly spec: object
  /** byteCode.approval of that artifact. */
  readonly approval: Uint8Array
}

export const FACTORY_KINDS: readonly FactoryKind[] = [
  { version: '1.1', spec: v1Spec, approval: new Uint8Array(Buffer.from(v1Spec.byteCode.approval, 'base64')) },
  { version: '2', spec: v2Spec, approval: new Uint8Array(Buffer.from(v2Spec.byteCode.approval, 'base64')) },
]

/** The kind of a version this build knows. */
export function factoryKind(v: FactoryVersion): FactoryKind {
  const k = FACTORY_KINDS.find((x) => x.version === v)
  if (k === undefined) throw new Error(`unknown factory version ${v}`)
  return k
}

/** The versions of the configured factories, by app id (what the startup checks found on chain). */
export type FactoryVersions = ReadonlyMap<bigint, FactoryVersion>

/**
 * The ARC-56 a factory is called through: its version's, from `versions`. A factory missing there
 * (a test that builds the keeper without the startup checks) is called through 1.1's, as before v2
 * existed; the methods the keeper and the cashback job call keep their signatures in every version.
 */
export function specOf(factory: bigint, versions: FactoryVersions | undefined): object {
  return factoryKind(versions?.get(factory) ?? '1.1').spec
}
