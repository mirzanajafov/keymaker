import { describe, expect, it } from 'vitest'
import { SessionAndAddressLimit } from '../src/server/limits.ts'
import { RateLimit } from '../src/server/rate-limit.ts'
import { addressWriteRate, sessionWriteRate } from '../src/server/rates.ts'

const minute = 60_000

function aWriteLimitAt(clock: { now: number }): SessionAndAddressLimit {
  return new SessionAndAddressLimit(new RateLimit(sessionWriteRate, () => clock.now), new RateLimit(addressWriteRate, () => clock.now))
}

describe('a limit per session and per address', () => {
  it('lets a session make 60 changes a minute and refuses the next on the session', () => {
    const clock = { now: 0 }
    const writes = aWriteLimitAt(clock)
    for (let write = 0; write < 60; write += 1) expect(writes.take('session', '203.0.113.9')).toBeUndefined()

    expect(writes.take('session', '203.0.113.9')).toBe('session')

    clock.now = minute + 1
    expect(writes.take('session', '203.0.113.9')).toBeUndefined()
  })

  it("lets an address make 600 changes an hour across its sessions, and gives the session's charge back when the address refuses", () => {
    const clock = { now: 0 }
    const writes = aWriteLimitAt(clock)
    for (let write = 0; write < 600; write += 1) {
      expect(writes.take(`session ${String(write % 10)}`, '203.0.113.9')).toBeUndefined()
      clock.now += 5_000
    }

    expect(writes.take('a new session', '203.0.113.9')).toBe('address')
    for (let write = 0; write < 60; write += 1) expect(writes.take('a new session', '198.51.100.7')).toBeUndefined()
  })
})
