import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'

const env = { DATABASE_URL: 'postgresql://localhost/keymaker', SERVICE_TOKEN: 'a-service-token-of-at-least-32-chars' }

describe('the configuration', () => {
  it('listens on 3160 with the documents schema, a one-second quantum, an hour of history and ten database connections unless told otherwise', () => {
    const config = loadConfig(env)

    expect(config).toMatchObject({
      port: 3160,
      databaseUrl: env.DATABASE_URL,
      databasePoolSize: 10,
      serviceToken: env.SERVICE_TOKEN,
      quantumMs: 1000,
      indexFullReadTimeoutMs: 60_000,
      gcWindowMs: 3_600_000,
      gcSweepMs: 60_000,
    })
    expect(config.schemaFile.replaceAll('\\', '/')).toMatch(/\/schemas\/documents\.zed$/)
    expect(
      loadConfig({
        ...env,
        PORT: '8080',
        QUANTUM_MS: '250',
        SCHEMA_FILE: '/etc/keymaker.zed',
        GC_WINDOW_MS: '500',
        GC_SWEEP_MS: '50',
        DATABASE_POOL_SIZE: '64',
      }),
    ).toMatchObject({
      port: 8080,
      databasePoolSize: 64,
      quantumMs: 250,
      schemaFile: '/etc/keymaker.zed',
      gcWindowMs: 500,
      gcSweepMs: 50,
    })
  })

  it.each(['0', '65536', '80.5', 'http', '-1', '0x1F90', '1e3', ' 8080 '])('rejects the port "%s"', (raw) => {
    expect(() => loadConfig({ ...env, PORT: raw })).toThrow(`PORT must be an integer between 1 and 65535, got "${raw}"`)
  })

  it.each(['0', '3600001'])('rejects the quantum "%s"', (raw) => {
    expect(() => loadConfig({ ...env, QUANTUM_MS: raw })).toThrow(`QUANTUM_MS must be an integer between 1 and 3600000, got "${raw}"`)
  })

  it.each(['1999', '604800001'])('rejects a GC window of %s ms, shorter than two quanta or longer than a week', (raw) => {
    expect(() => loadConfig({ ...env, GC_WINDOW_MS: raw })).toThrow(`GC_WINDOW_MS must be an integer between 2000 and 604800000, got "${raw}"`)
  })

  it.each(['49', '3600001'])('rejects a sweep every %s ms', (raw) => {
    expect(() => loadConfig({ ...env, GC_SWEEP_MS: raw })).toThrow(`GC_SWEEP_MS must be an integer between 50 and 3600000, got "${raw}"`)
  })

  it.each(['0', '1001'])('rejects a database pool of %s connections', (raw) => {
    expect(() => loadConfig({ ...env, DATABASE_POOL_SIZE: raw })).toThrow(`DATABASE_POOL_SIZE must be an integer between 1 and 1000, got "${raw}"`)
  })

  it('keeps the check caches and deduplication on and answers groups from the index unless told otherwise', () => {
    expect(loadConfig(env)).toMatchObject({ checkCaches: true, checkDedup: true, groupMode: 'index' })
    expect(loadConfig({ ...env, CHECK_DEDUP: 'off' })).toMatchObject({ checkCaches: true, checkDedup: false })
    expect(loadConfig({ ...env, CHECK_CACHES: 'off' })).toMatchObject({ checkCaches: false, checkDedup: false })
    expect(loadConfig({ ...env, CHECK_CACHES: 'off', GROUP_MODE: 'walk' })).toMatchObject({ checkCaches: false, groupMode: 'walk' })
    expect(loadConfig({ ...env, GROUP_MODE: 'cte' })).toMatchObject({ checkCaches: true, groupMode: 'cte' })
  })

  it('holds 100,000 answers and 200,000 shared-read subjects unless told otherwise', () => {
    expect(loadConfig(env)).toMatchObject({ cacheCapacities: { answers: 100_000, sharedReads: 200_000 } })
    expect(loadConfig({ ...env, ANSWER_CACHE_ENTRIES: '20000', SHARED_READ_CACHE_SUBJECTS: '5000' })).toMatchObject({
      cacheCapacities: { answers: 20_000, sharedReads: 5000 },
    })
  })

  it.each(['ANSWER_CACHE_ENTRIES', 'SHARED_READ_CACHE_SUBJECTS'].flatMap((name) => ['0', '10000001', '2e4'].map((raw) => [name, raw])))(
    'rejects %s set to "%s"',
    (name, raw) => {
      expect(() => loadConfig({ ...env, [name]: raw })).toThrow(`${name} must be an integer between 1 and 10000000, got "${raw}"`)
    },
  )

  it.each(['ANSWER_CACHE_ENTRIES', 'SHARED_READ_CACHE_SUBJECTS'])('refuses %s with the check caches off', (name) => {
    expect(() => loadConfig({ ...env, CHECK_CACHES: 'off', [name]: '10' })).toThrow(`${name} only applies with the check caches on, and CHECK_CACHES is off`)
  })

  it('refuses CHECK_CACHES and CHECK_DEDUP set to anything but on or off, GROUP_MODE set to anything but index, walk or cte, and the old GROUP_INDEX', () => {
    expect(() => loadConfig({ ...env, CHECK_CACHES: 'false' })).toThrow('CHECK_CACHES must be "on" or "off", got "false"')
    expect(() => loadConfig({ ...env, CHECK_DEDUP: 'no' })).toThrow('CHECK_DEDUP must be "on" or "off", got "no"')
    expect(() => loadConfig({ ...env, CHECK_CACHES: 'off', CHECK_DEDUP: 'on' })).toThrow(
      'CHECK_DEDUP only applies with the check caches on, and CHECK_CACHES is off',
    )
    expect(() => loadConfig({ ...env, GROUP_MODE: 'off' })).toThrow('GROUP_MODE must be one of index, walk, cte, got "off"')
    expect(() => loadConfig({ ...env, GROUP_INDEX: 'off' })).toThrow('GROUP_INDEX is gone: set GROUP_MODE to index, walk, cte instead')
  })

  it.each(['DATABASE_URL', 'SERVICE_TOKEN'])('requires %s', (name) => {
    expect(() => loadConfig({ ...env, [name]: '' })).toThrow(`${name} is required`)
  })

  it('refuses a service token shorter than 32 characters', () => {
    expect(() => loadConfig({ ...env, SERVICE_TOKEN: 'short' })).toThrow('SERVICE_TOKEN must be at least 32 characters')
  })
})
