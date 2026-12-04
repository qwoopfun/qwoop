/**
 * The QwoopFactory app ids a deployment serves, oldest first. The contracts are immutable: a new
 * factory version is deployed next to the old ones, which keep trading forever, so the backend
 * reads all of them and sends new launches to the last one (the current factory).
 *
 * From the environment: QWOOP_FACTORY_APP_IDS, comma-separated, oldest first; or the older single
 * QWOOP_FACTORY_APP_ID, read as a list of one. Setting both is an error unless they agree on the
 * current factory, so a stale single id can never silently send launches to an old factory.
 */
export function parseFactoryAppIds(list: string | undefined, single?: string | undefined): bigint[] {
  const parse = (v: string, name: string): bigint => {
    const t = v.trim()
    if (!/^\d{1,20}$/.test(t) || BigInt(t) === 0n || BigInt(t) >= 2n ** 64n) throw new Error(`${name}: "${v}" is not an app id`)
    return BigInt(t)
  }
  const fromList = list !== undefined && list.trim() !== '' ? list.split(',').map((v) => parse(v, 'QWOOP_FACTORY_APP_IDS')) : null
  const fromSingle = single !== undefined && single.trim() !== '' ? parse(single, 'QWOOP_FACTORY_APP_ID') : null
  if (fromList === null && fromSingle === null) throw new Error('QWOOP_FACTORY_APP_IDS (or QWOOP_FACTORY_APP_ID) is not set')
  if (fromList !== null) {
    if (new Set(fromList).size !== fromList.length) throw new Error('QWOOP_FACTORY_APP_IDS lists a factory twice')
    if (fromSingle !== null && fromSingle !== fromList.at(-1)) throw new Error('QWOOP_FACTORY_APP_ID is set and is not the last of QWOOP_FACTORY_APP_IDS (the current factory)')
    return fromList
  }
  return [fromSingle!]
}

/** The current factory: the one new launches go to (the last configured). */
export function currentFactory(ids: readonly bigint[]): bigint {
  const last = ids.at(-1)
  if (last === undefined) throw new Error('no factory configured')
  return last
}
