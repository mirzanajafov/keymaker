import { describe, expect, it } from 'vitest'
import { sessionCookieOptions } from '../src/server/session.ts'

describe("the demo's session cookie", () => {
  it('is httpOnly, Secure and SameSite=Lax across the whole site, and lasts as long as a sandbox can', () => {
    expect(sessionCookieOptions).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 24 * 3600 })
  })
})
