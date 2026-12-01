import { describe, expect, it } from 'vitest'
import { OpenLimit, TooManyOpens } from '../src/server/open-limit.ts'

const minute = 60_000

function aLimitAt(clock: { now: number }): OpenLimit {
  return new OpenLimit(() => clock.now)
}

describe('the limit on opening sandboxes', () => {
  it('lets an address open 10 sandboxes an hour and refuses the next until the oldest is an hour old', () => {
    const clock = { now: 0 }
    const limit = aLimitAt(clock)
    for (let open = 0; open < 10; open += 1) {
      limit.take('203.0.113.9')
      clock.now += minute
    }

    expect(() => {
      limit.take('203.0.113.9')
    }).toThrow(TooManyOpens)

    clock.now = 60 * minute + 1
    expect(() => {
      limit.take('203.0.113.9')
    }).not.toThrow()
  })

  it('counts each address on its own', () => {
    const limit = aLimitAt({ now: 0 })
    for (let open = 0; open < 10; open += 1) limit.take('203.0.113.9')

    expect(() => {
      limit.take('198.51.100.7')
    }).not.toThrow()
  })

  it('does not count refused opens against the hour', () => {
    const clock = { now: 0 }
    const limit = aLimitAt(clock)
    for (let open = 0; open < 10; open += 1) limit.take('203.0.113.9')
    clock.now = 30 * minute
    for (let refused = 0; refused < 10; refused += 1) {
      expect(() => {
        limit.take('203.0.113.9')
      }).toThrow(TooManyOpens)
    }

    clock.now = 60 * minute + 1

    expect(() => {
      limit.take('203.0.113.9')
    }).not.toThrow()
  })
})
