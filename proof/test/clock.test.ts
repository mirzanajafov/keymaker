import { setTimeout as sleep } from 'node:timers/promises'
import { until } from '@keymaker/service/test-support/until'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DatabaseClock, preciseNow, type TimedReading } from '../src/clock.ts'

const jumpMs = 3000
const within = 5

function aReadingAhead(byMs: number): TimedReading {
  const before = preciseNow()
  return { before, at: before + byMs, after: preciseNow() }
}

function aDatabaseAhead(by: () => number): () => Promise<TimedReading> {
  return () => Promise.resolve(aReadingAhead(by()))
}

function offsets(clock: DatabaseClock): number[] {
  return clock.readings.flatMap((reading) => ('offsetMs' in reading ? [reading.offsetMs] : []))
}

async function aRunningClock(read: () => Promise<TimedReading>, everyMs: number): Promise<DatabaseClock> {
  const clock = await DatabaseClock.start(read, everyMs)
  onTestFinished(() => clock.stop())
  return clock
}

describe("the recorder's database clock", () => {
  it('keeps stamping with its first offset when the database clock jumps, and its readings record the jump', async () => {
    let aheadMs = 0
    const clock = await aRunningClock(
      aDatabaseAhead(() => aheadMs),
      50,
    )

    aheadMs = jumpMs
    await until(() => Promise.resolve(offsets(clock).length >= 2), 'a second reading')

    expect(Math.abs(clock.now() - preciseNow())).toBeLessThan(within)
    expect(offsets(clock)[1]).toBeCloseTo(jumpMs, 0)
  })

  it('records a reading that failed and goes on reading', async () => {
    let calls = 0
    const clock = await aRunningClock(() => {
      calls += 1
      return calls === 2 ? Promise.reject(new Error('connection terminated')) : aDatabaseAhead(() => 0)()
    }, 10)

    await until(() => Promise.resolve(clock.readings.length >= 3), 'a reading after the failed one')

    expect(clock.readings[1]).toMatchObject({ failure: 'connection terminated' })
    expect(clock.readings[2]).toHaveProperty('offsetMs')
  })

  it('takes one last reading when it finishes, so a jump since the reading before is measured', async () => {
    let aheadMs = 0
    const clock = await aRunningClock(
      aDatabaseAhead(() => aheadMs),
      60_000,
    )

    aheadMs = jumpMs
    await clock.finish()

    expect(offsets(clock)).toHaveLength(2)
    expect(offsets(clock)[1]).toBeCloseTo(jumpMs, 0)
  })

  it('reads nothing more when it only stops', async () => {
    const clock = await aRunningClock(
      aDatabaseAhead(() => 0),
      60_000,
    )

    await clock.stop()

    expect(clock.readings).toHaveLength(1)
  })

  it('gives a second stop the first one, so neither returns before the reading in flight is recorded', async () => {
    let calls = 0
    let release: () => void = () => undefined
    const clock = await DatabaseClock.start(() => {
      calls += 1
      if (calls === 1) return Promise.resolve(aReadingAhead(0))
      return new Promise<TimedReading>((resolve) => {
        release = () => {
          resolve(aReadingAhead(0))
        }
      })
    }, 10)
    onTestFinished(() => {
      release()
      return clock.stop()
    })
    await until(() => Promise.resolve(calls >= 2), 'a reading in flight')

    const firstStop = clock.stop()
    const secondStop = clock.stop()
    let settled = false
    void secondStop.then(() => {
      settled = true
    })
    await sleep(20)
    expect(settled).toBe(false)

    release()
    await Promise.all([firstStop, secondStop])
    expect(clock.readings).toHaveLength(2)
  })
})
