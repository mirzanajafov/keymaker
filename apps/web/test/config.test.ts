import { describe, expect, it } from 'vitest'
import { loadWebConfig } from '../src/server/config.ts'

const env = {
  DATABASE_URL: 'postgresql://keymaker:keymaker@127.0.0.1:5460/keymaker',
  KEYMAKER_URL: 'http://keymaker:3160/',
  KEYMAKER_SERVICE_TOKEN: 'a-service-token-of-at-least-32-chars',
}

describe("the demo's configuration", () => {
  it('reads the database, the service and its token, without a trailing slash on the service', () => {
    expect(loadWebConfig(env)).toEqual({ databaseUrl: env.DATABASE_URL, keymakerUrl: 'http://keymaker:3160', serviceToken: env.KEYMAKER_SERVICE_TOKEN })
  })

  it.each(['DATABASE_URL', 'KEYMAKER_URL', 'KEYMAKER_SERVICE_TOKEN'])('requires %s', (name) => {
    expect(() => loadWebConfig({ ...env, [name]: '' })).toThrow(`${name} is required`)
  })

  it('refuses a service URL that is not http or https, and a token shorter than 32 characters', () => {
    expect(() => loadWebConfig({ ...env, KEYMAKER_URL: 'keymaker:3160' })).toThrow('KEYMAKER_URL must be an http or https URL, got "keymaker:3160"')
    expect(() => loadWebConfig({ ...env, KEYMAKER_SERVICE_TOKEN: 'short' })).toThrow('KEYMAKER_SERVICE_TOKEN must be at least 32 characters')
  })
})
