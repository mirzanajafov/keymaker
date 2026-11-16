import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'

const env = { DATABASE_URL: 'postgresql://localhost/keymaker' }

describe('the configuration', () => {
  it('listens on 3160 unless PORT says otherwise', () => {
    expect(loadConfig(env)).toEqual({ port: 3160, databaseUrl: env.DATABASE_URL })
    expect(loadConfig({ ...env, PORT: '' }).port).toBe(3160)
    expect(loadConfig({ ...env, PORT: '8080' }).port).toBe(8080)
  })

  it.each(['0', '65536', '80.5', 'http', '-1', '0x1F90', '1e3', ' 8080 '])('rejects the port "%s"', (raw) => {
    expect(() => loadConfig({ ...env, PORT: raw })).toThrow(`PORT must be an integer between 1 and 65535, got "${raw}"`)
  })

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({ DATABASE_URL: '' })).toThrow('DATABASE_URL is required')
  })
})
