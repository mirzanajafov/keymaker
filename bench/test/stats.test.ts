import { Histogram, type HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { describe, expect, it } from 'vitest'
import { latencyOf, parseStats, percentileMs, statsSince } from '../src/stats.ts'
import { aServiceStats } from './builders.ts'

function aHistogram(...times: number[]): HistogramSnapshot {
  const histogram = new Histogram()
  for (const ms of times) histogram.record(ms)
  return histogram.snapshot()
}

function indexStats(lagMs: number[], unnestMs: number[], memberships: number, lagsBelowZero = 0): ServiceStats['groupIndex'] {
  return {
    apply: { member: aHistogram(), nest: aHistogram(), unnest: aHistogram(...unnestMs) },
    lag: aHistogram(...lagMs),
    lagsBelowZero,
    entries: { memberships, descendantPairs: 3, history: 0 },
    builtInMs: 12,
  }
}

const evictedNothing = { answers: 0, sharedReads: 0 }

function someStats(
  evaluationMs: number[],
  checkQueries: number,
  answerHits: number,
  evicted = evictedNothing,
  groupIndex = indexStats([], [], 0),
): ServiceStats {
  return aServiceStats({
    checks: {
      evaluation: aHistogram(...evaluationMs),
      cache: { answerHits },
      occupancy: {
        answerEntries: answerHits,
        sharedReadEntries: 1,
        sharedReadSubjects: 3,
        sharedReadWeight: 4,
        answerEvictions: evicted.answers,
        sharedReadEvictions: evicted.sharedReads,
      },
    },
    database: { checkQueries, poolWait: aHistogram(0.02) },
    groupIndex,
    checkSnapshots: { minimize_latency: { window: checkQueries, head: 0, zookie: 0, exact: 0, horizon: 0 } },
    eventLoopDelay: aHistogram(0.5),
    cpuMicros: checkQueries * 1000,
    heapUsedBytes: checkQueries * 1e5,
  })
}

describe("a run's service stats", () => {
  it('are the difference between the reads before and after the run, and for the caches and the heap both the change and what they hold after it', () => {
    const run = statsSince(someStats([1, 1], 10, 3, { answers: 2, sharedReads: 5 }), someStats([1, 1, 5, 5, 5], 40, 7, { answers: 9, sharedReads: 13 }))

    expect(run.checks.evaluation).toMatchObject({ count: 3, sumMs: 15 })
    expect(percentileMs(run.checks.evaluation, 0.01)).toBe(percentileMs(aHistogram(5), 0.5))
    expect(run.checks.cache).toEqual({ answerHits: 4 })
    expect(run.database.checkQueries).toBe(30)
    expect(run.cpuMicros).toBe(30_000)
    expect([run.database.poolWait.count, run.eventLoopDelay.count]).toEqual([0, 0])
    expect(run.checkSnapshots.minimize_latency).toEqual({ window: 30, head: 0, zookie: 0, exact: 0, horizon: 0 })
    expect(run.checks.occupancy).toEqual({
      after: { answerEntries: 7, sharedReadEntries: 1, sharedReadSubjects: 3, sharedReadWeight: 4, answerEvictions: 9, sharedReadEvictions: 13 },
      change: { answerEntries: 4, sharedReadEntries: 0, sharedReadSubjects: 0, sharedReadWeight: 0, answerEvictions: 7, sharedReadEvictions: 8 },
    })
    expect(run.heapUsedBytes).toEqual({ after: 4e6, change: 3e6 })
  })

  it("carry the group index's apply times and lag as differences, and what it holds as of the read after the run", () => {
    const run = statsSince(
      someStats([], 0, 0, evictedNothing, indexStats([2], [], 10)),
      someStats([], 0, 0, evictedNothing, indexStats([2, 3, 40], [7], 14, 2)),
    )

    expect(run.groupIndex.lag).toMatchObject({ count: 2, sumMs: 43 })
    expect(run.groupIndex.lagsBelowZero).toBe(2)
    expect([run.groupIndex.apply.member.count, run.groupIndex.apply.unnest.count]).toEqual([0, 1])
    expect(run.groupIndex.entries).toEqual({ memberships: 14, descendantPairs: 3, history: 0 })
  })

  it('give a percentile as the upper bound of the bucket that holds it', () => {
    const histogram = aHistogram(...Array.from({ length: 98 }, () => 1), 40, 900)

    expect(percentileMs(histogram, 0.5)).toBeGreaterThanOrEqual(1)
    expect(percentileMs(histogram, 0.5)).toBeLessThan(1.05)
    expect(percentileMs(histogram, 0.99)).toBeGreaterThanOrEqual(40)
    expect(percentileMs(histogram, 0.99)).toBeLessThan(42)
    expect(percentileMs(histogram, 1)).toBeGreaterThanOrEqual(900)
    expect(latencyOf(histogram).meanMs).toBe(10.38)
  })

  it('have no percentiles or mean for a run with no samples', () => {
    expect(latencyOf(aHistogram())).toEqual({ p50Ms: Number.NaN, p99Ms: Number.NaN, meanMs: Number.NaN })
  })
})

describe("reading the service's stats", () => {
  it('takes stats with every field', () => {
    const stats = aServiceStats()

    expect(parseStats(JSON.stringify(stats))).toEqual(stats)
  })

  it.each(['answerEvictions', 'sharedReadEvictions'])('refuses stats without %s, so a cache that evicted can never read as clean', (missing) => {
    const stats = aServiceStats()
    const occupancy = Object.fromEntries(Object.entries(stats.checks.occupancy).filter(([field]) => field !== missing))

    expect(() => parseStats(JSON.stringify({ ...stats, checks: { ...stats.checks, occupancy } }))).toThrow("the service's stats read back as")
  })
})
