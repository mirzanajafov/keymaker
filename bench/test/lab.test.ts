import { Histogram } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { describe, expect, it } from 'vitest'
import { parseK6Summary, statsLogged } from '../src/k6.ts'
import { parseCgroup } from '../src/lab.ts'

function someStats(checkQueries: number): ServiceStats {
  const empty = new Histogram().snapshot()
  return { checks: { evaluation: empty, cache: { answerHits: 0 } }, database: { checkQueries, poolWait: empty }, eventLoopDelay: empty, cpuMicros: 0 }
}

const logged = (edge: string, at: number, stats: ServiceStats) =>
  `keymaker-stats ${edge} ${String(at)} ${Buffer.from(JSON.stringify(stats)).toString('base64')}`

describe('reading the lab', () => {
  it("reads a container's CPU time and memory from its cgroup files", () => {
    const cpuStat = ['usage_usec 1250000', 'user_usec 1000000', 'system_usec 250000', 'nr_periods 0', 'nr_throttled 0', 'throttled_usec 0']

    expect(parseCgroup([...cpuStat, '52428800', ''].join('\n'))).toEqual({ cpuUsec: 1_250_000, memoryBytes: 52_428_800 })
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

  it('finds the stats k6 logged at both edges of the measured part, whatever wraps the console line', () => {
    const consoleText = [
      `time="2026-11-18T14:30:00Z" level=info msg="${logged('before', 1_700_000_000_000, someStats(10))}" source=console`,
      logged('after', 1_700_000_070_200, someStats(40)),
    ].join('\n')

    expect(statsLogged(consoleText, 'before')).toMatchObject({ at: 1_700_000_000_000, stats: { database: { checkQueries: 10 } } })
    expect(statsLogged(consoleText, 'after')).toMatchObject({ at: 1_700_000_070_200, stats: { database: { checkQueries: 40 } } })
    expect(() => statsLogged('nothing logged', 'after')).toThrow('k6 logged no stats from after the measured part')
  })
})
