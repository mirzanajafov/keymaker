import { until } from '@keymaker/service/test-support/until'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DatabaseClock, preciseNow } from '../src/clock.ts'

const jumpMs = 3000
const within = 5

describe("the recorder's database clock", () => {
  it('stamps with the old offset until it reads again and with the new one after, and its slack covers the jump', async () => {
    let offsetMs = 0
    const clock = await DatabaseClock.start(() => Promise.resolve(new Date(preciseNow() + offsetMs)), 50)
    onTestFinished(() => clock.stop())
    expect(clock.slackMs).toBeLessThan(within)

    offsetMs = jumpMs
    expect(Math.abs(clock.now() - preciseNow())).toBeLessThan(within)
    await until(() => Promise.resolve(clock.readings.length >= 2), 'the second reading')

    expect(Math.abs(clock.now() - preciseNow() - jumpMs)).toBeLessThan(within)
    expect(clock.slackMs).toBeGreaterThanOrEqual(jumpMs)
    expect(clock.slackMs).toBeLessThan(jumpMs + within)
  })

  it('fails when it stops if a later reading failed, so a run never ends on a stale clock unnoticed', async () => {
    let calls = 0
    const clock = await DatabaseClock.start(() => {
      calls += 1
      return calls === 1 ? Promise.resolve(new Date()) : Promise.reject(new Error('connection terminated'))
    }, 10)

    await until(() => Promise.resolve(calls >= 2), 'the second reading')

    await expect(clock.stop()).rejects.toThrow('reading the database clock again failed: connection terminated')
  })
})
