import type { CacheOccupancy } from '@keymaker/service/check/checker'
import type { HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { fieldsOf } from './json.ts'

export interface Latency {
  p50Ms: number
  p99Ms: number
  meanMs: number
}

const isNumber = (value: unknown) => typeof value === 'number'

function isHistogram(value: unknown): value is HistogramSnapshot {
  const { boundsMs, counts, count, sumMs } = fieldsOf(value)
  return [boundsMs, counts].every((list) => Array.isArray(list) && list.every(isNumber)) && isNumber(count) && isNumber(sumMs)
}

function isGroupIndexStats(value: unknown): value is ServiceStats['groupIndex'] {
  const { apply, lag, lagsBelowZero, entries, builtInMs } = fieldsOf(value)
  const { member, nest, unnest } = fieldsOf(apply)
  const { memberships, descendantPairs, history } = fieldsOf(entries)
  return [member, nest, unnest, lag].every(isHistogram) && [lagsBelowZero, memberships, descendantPairs, history, builtInMs].every(isNumber)
}

type Choices = ServiceStats['checkSnapshots']['minimize_latency']

const consistencyModes = ['minimize_latency', 'fully_consistent', 'at_least_as_fresh', 'at_exact_snapshot'] as const

function isChoices(value: unknown): value is Choices {
  const { window, head, zookie, exact, horizon } = fieldsOf(value)
  return [window, head, zookie, exact, horizon].every(isNumber)
}

function isServiceStats(value: unknown): value is ServiceStats {
  const { checks, database, groupIndex, checkSnapshots, eventLoopDelay, cpuMicros, heapUsedBytes } = fieldsOf(value)
  const { evaluation, cache, occupancy } = fieldsOf(checks)
  const { answerEntries, sharedReadEntries, sharedReadSubjects, sharedReadWeight, answerEvictions, sharedReadEvictions } = fieldsOf(occupancy)
  const byMode = fieldsOf(checkSnapshots)
  const { checkQueries, poolWait } = fieldsOf(database)
  return (
    isHistogram(evaluation) &&
    isHistogram(poolWait) &&
    isGroupIndexStats(groupIndex) &&
    isHistogram(eventLoopDelay) &&
    [
      checkQueries,
      cpuMicros,
      heapUsedBytes,
      answerEntries,
      sharedReadEntries,
      sharedReadSubjects,
      sharedReadWeight,
      answerEvictions,
      sharedReadEvictions,
    ].every(isNumber) &&
    consistencyModes.every((mode) => isChoices(byMode[mode])) &&
    Object.values(fieldsOf(cache)).every(isNumber)
  )
}

export function parseStats(text: string): ServiceStats {
  const stats: unknown = JSON.parse(text)
  if (!isServiceStats(stats)) throw new Error(`the service's stats read back as ${text}`)
  return stats
}

function histogramSince(before: HistogramSnapshot, after: HistogramSnapshot): HistogramSnapshot {
  return {
    boundsMs: after.boundsMs,
    counts: after.counts.map((count, bucket) => count - (before.counts[bucket] ?? 0)),
    count: after.count - before.count,
    sumMs: after.sumMs - before.sumMs,
  }
}

export interface Level<T> {
  after: T
  change: T
}

export type RunStats = Omit<ServiceStats, 'checks' | 'heapUsedBytes'> & {
  checks: Omit<ServiceStats['checks'], 'occupancy'> & { occupancy: Level<CacheOccupancy> }
  heapUsedBytes: Level<number>
}

function occupancySince(before: CacheOccupancy, after: CacheOccupancy): CacheOccupancy {
  return {
    answerEntries: after.answerEntries - before.answerEntries,
    sharedReadEntries: after.sharedReadEntries - before.sharedReadEntries,
    sharedReadSubjects: after.sharedReadSubjects - before.sharedReadSubjects,
    sharedReadWeight: after.sharedReadWeight - before.sharedReadWeight,
    answerEvictions: after.answerEvictions - before.answerEvictions,
    sharedReadEvictions: after.sharedReadEvictions - before.sharedReadEvictions,
  }
}

function choicesSince(before: Choices, after: Choices): Choices {
  return {
    window: after.window - before.window,
    head: after.head - before.head,
    zookie: after.zookie - before.zookie,
    exact: after.exact - before.exact,
    horizon: after.horizon - before.horizon,
  }
}

export function statsSince(before: ServiceStats, after: ServiceStats): RunStats {
  return {
    checks: {
      evaluation: histogramSince(before.checks.evaluation, after.checks.evaluation),
      cache: Object.fromEntries(Object.entries(after.checks.cache).map(([name, count]) => [name, count - (before.checks.cache[name] ?? 0)])),
      occupancy: { after: after.checks.occupancy, change: occupancySince(before.checks.occupancy, after.checks.occupancy) },
    },
    database: {
      checkQueries: after.database.checkQueries - before.database.checkQueries,
      poolWait: histogramSince(before.database.poolWait, after.database.poolWait),
    },
    groupIndex: {
      apply: {
        member: histogramSince(before.groupIndex.apply.member, after.groupIndex.apply.member),
        nest: histogramSince(before.groupIndex.apply.nest, after.groupIndex.apply.nest),
        unnest: histogramSince(before.groupIndex.apply.unnest, after.groupIndex.apply.unnest),
      },
      lag: histogramSince(before.groupIndex.lag, after.groupIndex.lag),
      lagsBelowZero: after.groupIndex.lagsBelowZero - before.groupIndex.lagsBelowZero,
      entries: after.groupIndex.entries,
      builtInMs: after.groupIndex.builtInMs,
    },
    checkSnapshots: {
      minimize_latency: choicesSince(before.checkSnapshots.minimize_latency, after.checkSnapshots.minimize_latency),
      fully_consistent: choicesSince(before.checkSnapshots.fully_consistent, after.checkSnapshots.fully_consistent),
      at_least_as_fresh: choicesSince(before.checkSnapshots.at_least_as_fresh, after.checkSnapshots.at_least_as_fresh),
      at_exact_snapshot: choicesSince(before.checkSnapshots.at_exact_snapshot, after.checkSnapshots.at_exact_snapshot),
    },
    eventLoopDelay: histogramSince(before.eventLoopDelay, after.eventLoopDelay),
    cpuMicros: after.cpuMicros - before.cpuMicros,
    heapUsedBytes: { after: after.heapUsedBytes, change: after.heapUsedBytes - before.heapUsedBytes },
  }
}

export function statsDuring({
  before,
  after,
}: {
  before: { stats: ServiceStats | undefined }
  after: { stats: ServiceStats | undefined }
}): RunStats | undefined {
  return before.stats === undefined || after.stats === undefined ? undefined : statsSince(before.stats, after.stats)
}

export function percentileMs({ boundsMs, counts, count }: HistogramSnapshot, quantile: number): number {
  if (count === 0) return Number.NaN
  const rank = Math.ceil(quantile * count)
  let seen = 0
  for (const [bucket, inBucket] of counts.entries()) {
    seen += inBucket
    if (seen >= rank) return boundsMs[bucket] ?? Number.POSITIVE_INFINITY
  }
  throw new Error(`the histogram's buckets hold fewer than its count of ${String(count)}`)
}

export function latencyOf(histogram: HistogramSnapshot): Latency {
  return { p50Ms: percentileMs(histogram, 0.5), p99Ms: percentileMs(histogram, 0.99), meanMs: histogram.sumMs / histogram.count }
}
