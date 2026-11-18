import { describe, expect, it } from 'vitest'
import { Histogram } from '../src/stats/histogram.ts'

const { boundsMs } = new Histogram().snapshot()

function bucketOf(ms: number): number {
  const histogram = new Histogram()
  histogram.record(ms)
  return histogram.snapshot().counts.findIndex((count) => count > 0)
}

describe('a latency histogram', () => {
  it('spaces its bounds 16 to a doubling, from 10 µs to past a minute', () => {
    expect(boundsMs[0]).toBe(0.01)
    expect(boundsMs[16]).toBeCloseTo(0.02)
    expect(boundsMs.at(-1)).toBeGreaterThan(60_000)
  })

  it('counts a time in the first bucket whose bound holds it', () => {
    for (const ms of [0.013, 0.5, 1, 7.3, 250, 4999]) {
      const bucket = bucketOf(ms)
      expect(boundsMs[bucket - 1]).toBeLessThan(ms)
      expect(boundsMs[bucket]).toBeGreaterThanOrEqual(ms)
    }
  })

  it('counts anything up to 10 µs in the first bucket and anything past the last bound in one more', () => {
    expect([bucketOf(0), bucketOf(0.01), bucketOf(100_000)]).toEqual([0, 0, boundsMs.length])
  })

  it('keeps the count and the sum, so the mean is exact', () => {
    const histogram = new Histogram()
    for (const ms of [1, 2, 4.5]) histogram.record(ms)

    expect(histogram.snapshot()).toMatchObject({ count: 3, sumMs: 7.5 })
  })
})
