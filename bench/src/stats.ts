import type { HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { fieldsOf } from './json.ts'
import { serviceToken, serviceUrl } from './lab.ts'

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

function isServiceStats(value: unknown): value is ServiceStats {
  const { checks, database, eventLoopDelay } = fieldsOf(value)
  const { evaluation, cache } = fieldsOf(checks)
  const { checkQueries, poolWait } = fieldsOf(database)
  return (
    isHistogram(evaluation) && isHistogram(poolWait) && isHistogram(eventLoopDelay) && isNumber(checkQueries) && Object.values(fieldsOf(cache)).every(isNumber)
  )
}

export async function readStats(): Promise<ServiceStats> {
  const response = await fetch(`${serviceUrl}/internal/stats`, { headers: { authorization: `Bearer ${serviceToken}` } })
  const stats: unknown = await response.json()
  if (!response.ok || !isServiceStats(stats)) throw new Error(`the service's stats answered ${String(response.status)} with ${JSON.stringify(stats)}`)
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

export function statsSince(before: ServiceStats, after: ServiceStats): ServiceStats {
  return {
    checks: {
      evaluation: histogramSince(before.checks.evaluation, after.checks.evaluation),
      cache: Object.fromEntries(Object.entries(after.checks.cache).map(([name, count]) => [name, count - (before.checks.cache[name] ?? 0)])),
    },
    database: {
      checkQueries: after.database.checkQueries - before.database.checkQueries,
      poolWait: histogramSince(before.database.poolWait, after.database.poolWait),
    },
    eventLoopDelay: histogramSince(before.eventLoopDelay, after.eventLoopDelay),
  }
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
