import { describe, expect, it } from 'vitest'
import { RateLimit } from '../src/server/rate-limit.ts'

const minute = 60_000
const tenAnHour = { limit: 10, windowMs: 60 * minute }
const visitor = '203.0.113.9'

describe('a rate limit', () => {
  it('lets a key take its limit in a window and refuses the next until the oldest take leaves the window', () => {
    const clock = { now: 0 }
    const limit = new RateLimit(tenAnHour, () => clock.now)
    for (let take = 0; take < 10; take += 1) {
      expect(limit.take(visitor)).toBe(clock.now)
      clock.now += minute
    }

    expect(limit.take(visitor)).toBeUndefined()

    clock.now = 60 * minute + 1
    expect(limit.take(visitor)).toBe(clock.now)
  })

  it('counts each key on its own', () => {
    const limit = new RateLimit(tenAnHour, () => 0)
    for (let take = 0; take < 10; take += 1) limit.take(visitor)

    expect(limit.take('198.51.100.7')).toBeDefined()
  })

  it('does not count refused takes against the window', () => {
    const clock = { now: 0 }
    const limit = new RateLimit(tenAnHour, () => clock.now)
    for (let take = 0; take < 10; take += 1) limit.take(visitor)
    clock.now = 30 * minute
    for (let refused = 0; refused < 10; refused += 1) expect(limit.take(visitor)).toBeUndefined()

    clock.now = 60 * minute + 1

    expect(limit.take(visitor)).toBeDefined()
  })

  it('takes a take given back off the window, so the key can take again', () => {
    const clock = { now: 0 }
    const limit = new RateLimit(tenAnHour, () => clock.now)
    for (let take = 0; take < 9; take += 1) limit.take(visitor)
    clock.now = minute
    const failed = limit.take(visitor)
    if (failed === undefined) throw new Error('the tenth take should be allowed')

    limit.giveBack(visitor, failed)

    expect(limit.take(visitor)).toBeDefined()
    expect(limit.take(visitor)).toBeUndefined()
  })

  it("keeps at most its bound of keys by dropping the one that took longest ago, which only ever resets that key's count", () => {
    const limit = new RateLimit({ limit: 1, windowMs: minute }, () => 0, 2)
    limit.take('first')
    limit.take('second')

    limit.take('third')

    expect([limit.take('second'), limit.take('third'), limit.take('first')]).toEqual([undefined, undefined, 0])
  })
})
