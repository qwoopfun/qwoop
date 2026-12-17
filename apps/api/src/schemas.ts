import algosdk from 'algosdk'
import { z } from 'zod'

/**
 * The request fields every route checks the same way. Ids, rounds and amounts the API stores fit a
 * Postgres bigint (2^63 - 1): a bigger number is a bad request, not a server error.
 */

export const address = z.string().regex(/^[A-Z2-7]{58}$/, 'an Algorand address').refine((v) => algosdk.isValidAddress(v), 'an Algorand address (bad checksum)')
/** An id, a round or an amount the database holds: 0 to 2^63 - 1. */
export const uint = z.coerce.bigint().min(0n).max(2n ** 63n - 1n)
/** An ASA id (never 0, which is ALGO). */
export const assetIdField = z.coerce.bigint().min(1n).max(2n ** 63n - 1n)
/** A positive uint64 an app call takes as it is (an amount, a minimum output, an app id). */
export const u64 = z.coerce.bigint().min(1n).max(2n ** 64n - 1n)
/** A time the contracts compare with the chain's clock, unix seconds. */
export const unixSeconds = z.coerce.bigint().min(1n).max(2n ** 40n)
/** Unix seconds up to the year 2100: past that a Date is invalid and the query would fail. */
export const UNIX_MAX = 4_102_444_800
