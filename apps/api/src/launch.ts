import { currentFactory } from '@qwoop/db'
import { z } from 'zod'

/**
 * A launch as the chain names it: each QwoopFactory numbers its launches from 0, so a launch id
 * means nothing without its factory. Requests may leave the factory out (`factory` in a query,
 * `factoryAppId` in a body): it then means the current factory, which keeps every client written
 * for a single factory working until a second one exists.
 */
export interface LaunchRef {
  factory: bigint
  launchId: bigint
}

/** One string per launch, for maps and the WebSocket channel. */
export const launchKey = (factory: bigint, launchId: bigint): string => `${factory}:${launchId}`

/** A factory app id as a request may give it (optional: the current factory). */
export const factoryField = z.coerce.bigint().min(1n).max(2n ** 64n - 1n).optional()

/** The factory a request names, or the current one; a factory this API does not serve is a 400. */
export function resolveFactory(configured: readonly bigint[], asked: bigint | undefined): bigint {
  if (asked === undefined) return currentFactory(configured)
  if (!configured.includes(asked)) throw Object.assign(new Error('unknown_factory'), { statusCode: 400 })
  return asked
}
