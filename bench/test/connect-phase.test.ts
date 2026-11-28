import { describe, expect, it } from 'vitest'
import { connectedFirst, poolOf, windowOf } from '../k6/schedules.ts'

const warmUp = { executor: 'constant-arrival-rate', startTime: '0ms', duration: '2000ms', preAllocatedVUs: 50, maxVUs: 50 } as const
const measured = { executor: 'constant-arrival-rate', startTime: '2000ms', duration: '70000ms', preAllocatedVUs: 200, maxVUs: 200 } as const
const edgeBefore = { executor: 'shared-iterations', startTime: '2000ms', vus: 1, iterations: 1 } as const

describe("a scenario's window, the way k6 plans its VUs", () => {
  it('runs from its start through its duration or its max duration, then its graceful stop', () => {
    expect(windowOf(measured)).toEqual({ startMs: 2000, endMs: 2000 + 70_000 + 30_000, vus: 200 })
    expect(windowOf(edgeBefore)).toEqual({ startMs: 2000, endMs: 2000 + 600_000 + 30_000, vus: 1 })
    expect(windowOf({ ...measured, gracefulStop: '0s' })).toEqual({ startMs: 2000, endMs: 72_000, vus: 200 })
    expect(windowOf({ startTime: '1000ms', maxDuration: '5s', gracefulStop: '0ms', vus: 3 })).toEqual({ startMs: 1000, endMs: 6000, vus: 3 })
  })

  it('holds as many VUs as an arrival-rate scenario may grow to, not only those it starts with', () => {
    expect(windowOf({ duration: '1000ms', preAllocatedVUs: 10, maxVUs: 50 }).vus).toBe(50)
    expect(windowOf({ duration: '1000ms', preAllocatedVUs: 10 }).vus).toBe(10)
  })

  it("refuses a duration written in a unit this runner doesn't write", () => {
    expect(() => windowOf({ duration: '1m10s' })).toThrow('"1m10s" isn\'t a k6 duration this runner writes')
  })
})

describe('the connect phase', () => {
  it('connects as many VUs as the later scenarios ever need at once, and counts windows that only touch as apart', () => {
    expect(
      poolOf([
        { startMs: 0, endMs: 32_000, vus: 50 },
        { startMs: 2000, endMs: 102_000, vus: 200 },
        { startMs: 2000, endMs: 632_000, vus: 1 },
        { startMs: 72_200, endMs: 702_200, vus: 1 },
      ]),
    ).toBe(251)
    expect(
      poolOf([
        { startMs: 0, endMs: 2000, vus: 200 },
        { startMs: 3000, endMs: 15_000, vus: 200 },
        { startMs: 15_000, endMs: 27_000, vus: 200 },
      ]),
    ).toBe(200)
  })

  it('runs once on that many VUs, 25 ms for each, with no graceful stop, and moves every later scenario on by as much, so its window only touches theirs', () => {
    const scenarios = connectedFirst({ warmUp, measured, edgeBefore })

    expect(scenarios).toEqual({
      connect: { executor: 'per-vu-iterations', exec: 'connect', vus: 251, iterations: 1, startTime: '0ms', maxDuration: '6275ms', gracefulStop: '0ms' },
      warmUp: { ...warmUp, startTime: '6275ms' },
      measured: { ...measured, startTime: '8275ms' },
      edgeBefore: { ...edgeBefore, startTime: '8275ms' },
    })
    expect(poolOf(Object.values(scenarios).map(windowOf))).toBe(251)
  })

  it('grows with the pool, so a pool that takes longer to connect gets the time, and never runs under 5 s', () => {
    const connectOf = (vus: number) => connectedFirst({ measured: { ...measured, preAllocatedVUs: vus, maxVUs: vus } }).connect

    expect([20, 200, 461, 1000].map(connectOf)).toMatchObject(['5000ms', '5000ms', '11525ms', '25000ms'].map((maxDuration) => ({ maxDuration })))
  })
})
