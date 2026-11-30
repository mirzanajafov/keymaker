import { setTimeout as sleep } from 'node:timers/promises'
import { until } from '@keymaker/service/test-support/until'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DatabaseClock, preciseNow, type TimedReading } from '../src/clock.ts'
import type { ClockReading } from '../src/history.ts'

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

  it('hands each reading it keeps to its listener as it takes it, a failed one too', async () => {
    let calls = 0
    const handed: ClockReading[] = []
    const clock = await DatabaseClock.start(
      () => {
        calls += 1
        return calls === 2 ? Promise.reject(new Error('connection terminated')) : aDatabaseAhead(() => 0)()
      },
      10,
      (reading) => {
        handed.push(reading)
      },
    )
    onTestFinished(() => clock.stop())

    await until(() => Promise.resolve(clock.readings.length >= 3), 'a reading after the failed one')
    await clock.stop()

    expect(handed).toEqual(clock.readings)
    expect(handed[1]).toMatchObject({ failure: 'connection terminated' })
  })

  it("keeps a listener's failure out of its timer, stops reading and reports the failure from stop()", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled)
    })
    let handed = 0
    const clock = await DatabaseClock.start(
      aDatabaseAhead(() => 0),
      10,
      () => {
        handed += 1
        if (handed === 2) throw new Error('the record is gone')
      },
    )

    await until(() => Promise.resolve(handed >= 2), 'the second reading')
    await sleep(50)

    expect(clock.readings).toHaveLength(2)
    await expect(clock.stop()).rejects.toThrow('the record is gone')
    expect(unhandled).toEqual([])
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
