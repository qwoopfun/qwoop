/**
 * A launch is named by its factory and its launch id: every QwoopFactory numbers its launches from
 * 0, so launch 7 of one factory and launch 7 of the next are two different tokens. Anything that
 * matches, keys or looks up a launch goes through here, never through the launch id alone. (The
 * asset id is unique across factories and is the other safe key.)
 */
export interface LaunchRef {
  /** The QwoopFactory app id, a decimal string. */
  readonly factoryAppId: string
  /** The launch's number on that factory, a decimal string. */
  readonly launchId: string
}

/** One string per launch: React keys, maps, the WebSocket channel. */
export const launchKey = (r: LaunchRef): string => `${r.factoryAppId}:${r.launchId}`

export const sameLaunch = (a: LaunchRef, b: LaunchRef): boolean => a.factoryAppId === b.factoryAppId && a.launchId === b.launchId

/** The entry of a list (positions, window deposits, held coins) that is this launch. */
export function findLaunch<T extends LaunchRef>(list: readonly T[] | null | undefined, ref: LaunchRef): T | undefined {
  return list?.find((x) => sameLaunch(x, ref))
}

/** Just the two fields, for request bodies (`{ launchId, factoryAppId }`). */
export const refOf = (r: LaunchRef): LaunchRef => ({ factoryAppId: r.factoryAppId, launchId: r.launchId })

/** `factory=<app id>` for a query string; empty when the factory is unknown (the API then means its current one). */
export const factoryParam = (r: Pick<LaunchRef, 'factoryAppId'>): string => (r.factoryAppId ? `factory=${encodeURIComponent(r.factoryAppId)}` : '')

/** The live channel of one launch on the API's WebSocket. */
export const launchChannel = (r: LaunchRef): string => `launch:${r.factoryAppId}:${r.launchId}`
