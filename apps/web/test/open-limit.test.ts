import { describe, expect, it } from 'vitest'
import { OpenLimit } from '../src/server/open-limit.ts'

const minute = 60_000
const visitor = '203.0.113.9'

function aLimitAt(clock: { now: number }): OpenLimit {
  return new OpenLimit(() => clock.now)
}

describe('the limit on opening sandboxes', () => {
  it('lets an address open 10 sandboxes an hour and refuses the next until the oldest is an hour old', () => {
    const clock = { now: 0 }
    const limit = aLimitAt(clock)
    for (let open = 0; open < 10; open += 1) {
      expect(limit.take(visitor)).toBe(clock.now)
      clock.now += minute
    }

    expect(limit.take(visitor)).toBeUndefined()

    clock.now = 60 * minute + 1
    expect(limit.take(visitor)).toBe(clock.now)
  })

  it('counts each address on its own', () => {
    const limit = aLimitAt({ now: 0 })
    for (let open = 0; open < 10; open += 1) limit.take(visitor)

    expect(limit.take('198.51.100.7')).toBeDefined()
  })

  it('does not count refused opens against the hour', () => {
    const clock = { now: 0 }
    const limit = aLimitAt(clock)
    for (let open = 0; open < 10; open += 1) limit.take(visitor)
    clock.now = 30 * minute
    for (let refused = 0; refused < 10; refused += 1) expect(limit.take(visitor)).toBeUndefined()

    clock.now = 60 * minute + 1

    expect(limit.take(visitor)).toBeDefined()
  })

  it('takes an open given back off the hour, so the address can open again', () => {
    const clock = { now: 0 }
    const limit = aLimitAt(clock)
    for (let open = 0; open < 9; open += 1) limit.take(visitor)
    clock.now = minute
    const failed = limit.take(visitor)
    if (failed === undefined) throw new Error('the tenth open should be allowed')

    limit.giveBack(visitor, failed)

    expect(limit.take(visitor)).toBeDefined()
    expect(limit.take(visitor)).toBeUndefined()
  })
})
