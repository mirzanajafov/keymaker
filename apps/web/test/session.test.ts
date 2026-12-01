import { describe, expect, it } from 'vitest'
import { sessionCookie, sessionCookieOptions } from '../src/server/session.ts'

describe("the demo's session cookie", () => {
  it('is httpOnly, Secure and SameSite=Lax across the whole site, and lasts as long as a sandbox can', () => {
    expect(sessionCookieOptions).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 24 * 3600 })
  })

  it('carries the __Host- prefix, which browsers accept only when Secure, on path / and with no Domain, so a sibling subdomain cannot plant one', () => {
    expect(sessionCookie.startsWith('__Host-')).toBe(true)
    expect(sessionCookieOptions).not.toHaveProperty('domain')
  })
})
