import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { Gate } from '../src/check/gate.ts'

describe('a gate', () => {
  it('never runs more than its limit at once, and runs everything', async () => {
    const gate = new Gate(3)
    let running = 0
    let most = 0

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        gate.run(async () => {
          running += 1
          most = Math.max(most, running)
          await sleep(index % 3)
          running -= 1
          return index
        }),
      ),
    )

    expect(most).toBe(3)
    expect(results).toEqual(Array.from({ length: 20 }, (_, index) => index))
  })
})
