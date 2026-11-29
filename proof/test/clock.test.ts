import { until } from '@keymaker/service/test-support/until'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DatabaseClock, preciseNow, type TimedReading } from '../src/clock.ts'

const jumpMs = 3000
const within = 5

function aDatabaseAhead(by: () => number): () => Promise<TimedReading> {
  return () => {
    const before = preciseNow()
    return Promise.resolve({ before, at: before + by(), after: preciseNow() })
  }
}

function offsets(clock: DatabaseClock): number[] {
  return clock.readings.flatMap((reading) => ('offsetMs' in reading ? [reading.offsetMs] : []))
}

describe("the recorder's database clock", () => {
  it('keeps stamping with its first offset when the database clock jumps, and its slack covers the jump', async () => {
    let aheadMs = 0
    const clock = await DatabaseClock.start(
      aDatabaseAhead(() => aheadMs),
      50,
    )
    onTestFinished(() => clock.stop())
    expect(clock.slackMs).toBeLessThan(within)

    aheadMs = jumpMs
    await until(() => Promise.resolve(offsets(clock).length >= 2), 'a second reading')

    expect(Math.abs(clock.now() - preciseNow())).toBeLessThan(within)
    expect(offsets(clock)[1]).toBeCloseTo(jumpMs, 0)
    expect(clock.slackMs).toBeGreaterThanOrEqual(jumpMs)
    expect(clock.slackMs).toBeLessThan(jumpMs + within)
  })

  it('records a reading that failed and goes on reading, and stops without throwing', async () => {
    let calls = 0
    const clock = await DatabaseClock.start(() => {
      calls += 1
      return calls === 2 ? Promise.reject(new Error('connection terminated')) : aDatabaseAhead(() => 0)()
    }, 10)

    await until(() => Promise.resolve(clock.readings.length >= 3), 'a reading after the failed one')
    await clock.stop()

    expect(clock.readings[1]).toMatchObject({ failure: 'connection terminated' })
    expect(clock.readings[2]).toHaveProperty('offsetMs')
  })

  it('takes one last reading when it stops, so the slack covers the time since the one before', async () => {
    let aheadMs = 0
    const clock = await DatabaseClock.start(
      aDatabaseAhead(() => aheadMs),
      60_000,
    )

    aheadMs = jumpMs
    await clock.stop()

    expect(offsets(clock)).toHaveLength(2)
    expect(clock.slackMs).toBeGreaterThanOrEqual(jumpMs)
  })
})
