import { describe, expect, it } from 'vitest'
import { launchPath } from '../lib/api'
import { factoryParam, findLaunch, launchChannel, launchKey, sameLaunch } from '../lib/launch'

// launch 7 on the first factory and launch 7 on the second are two different tokens
const OLD = { factoryAppId: '1001', launchId: '7' }
const NEW = { factoryAppId: '2002', launchId: '7' }

describe('launches on several factories', () => {
  it('never takes the same launch id on another factory for the same launch', () => {
    expect(sameLaunch(OLD, NEW)).toBe(false)
    expect(sameLaunch(OLD, { ...OLD })).toBe(true)
    expect(launchKey(OLD)).not.toBe(launchKey(NEW))
    expect(launchChannel(OLD)).toBe('launch:1001:7')
    expect(launchChannel(NEW)).toBe('launch:2002:7')
  })

  it('finds the position of the right factory, whatever the order', () => {
    const positions = [
      { ...OLD, assetId: '501', inApp: '10' },
      { ...NEW, assetId: '502', inApp: '20' },
    ]
    expect(findLaunch(positions, NEW)?.assetId).toBe('502')
    expect(findLaunch(positions, OLD)?.assetId).toBe('501')
    expect(findLaunch([...positions].reverse(), OLD)?.assetId).toBe('501')
    expect(findLaunch(positions, { factoryAppId: '3003', launchId: '7' })).toBeUndefined()
    expect(findLaunch(null, OLD)).toBeUndefined()
  })

  it('keeps one entry per launch in a keyed map', () => {
    const m = new Map([OLD, NEW].map((r) => [launchKey(r), r]))
    expect(m.size).toBe(2)
  })

  it('names the factory on every per-launch request', () => {
    expect(launchPath(NEW)).toBe('/v1/launches/7?factory=2002')
    expect(launchPath(NEW, '/trades', 'limit=60')).toBe('/v1/launches/7/trades?factory=2002&limit=60')
    expect(launchPath({ factoryAppId: '', launchId: '7' }, '/holders', 'limit=20')).toBe('/v1/launches/7/holders?limit=20')
    expect(factoryParam(OLD)).toBe('factory=1001')
  })
})
