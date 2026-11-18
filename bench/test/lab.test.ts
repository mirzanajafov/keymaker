import { describe, expect, it } from 'vitest'
import { parseK6Summary } from '../src/k6.ts'
import { parseCgroup } from '../src/lab.ts'

describe('reading the lab', () => {
  it("reads a container's CPU time and memory from its cgroup files", () => {
    const cpuStat = ['usage_usec 1250000', 'user_usec 1000000', 'system_usec 250000', 'nr_periods 0', 'nr_throttled 0', 'throttled_usec 0']

    expect(parseCgroup([...cpuStat, '52428800', '73400320', ''].join('\n'))).toEqual({
      cpuUsec: 1_250_000,
      memoryBytes: 52_428_800,
      memoryPeakBytes: 73_400_320,
    })
    expect(() => parseCgroup(cpuStat.join('\n'))).toThrow('the cgroup files read back as')
  })

  it("reads k6's summary of a run, and refuses one with a number missing", () => {
    const summary = { latencyMs: { med: 0.8, 'p(99)': 2.5, 'p(99.9)': 4, max: 9 }, requests: 3000, failedRequests: 1, wrongAnswers: 0, dropped: 2 }

    expect(parseK6Summary(JSON.stringify(summary))).toEqual({
      p50Ms: 0.8,
      p99Ms: 2.5,
      p999Ms: 4,
      maxMs: 9,
      requests: 3000,
      failedRequests: 1,
      wrongAnswers: 0,
      dropped: 2,
    })
    expect(() => parseK6Summary(JSON.stringify({ ...summary, dropped: undefined }))).toThrow("k6's summary has no number dropped")
  })
})
