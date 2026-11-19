import { Histogram } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { clockOffset } from '../src/clock.ts'
import { type ChecksRun, edgeLogged, measuredWindow, parseK6Summary } from '../src/k6.ts'
import { changesThatBlockTheLab, generatorCpus, parseCgroup } from '../src/lab.ts'

function someStats(checkQueries: number): ServiceStats {
  const empty = new Histogram().snapshot()
  return {
    checks: { evaluation: empty, cache: { answerHits: 0 } },
    database: { checkQueries, poolWait: empty },
    groupIndex: {
      apply: { member: empty, nest: empty, unnest: empty },
      lag: empty,
      lagsBelowZero: 0,
      entries: { memberships: 0, descendantPairs: 0, history: 0 },
      builtInMs: 0,
    },
    eventLoopDelay: empty,
    cpuMicros: 0,
  }
}

const logged = (edge: string, at: number, stats: ServiceStats) => `keymaker-edge ${edge} ${String(at)} ${Buffer.from(JSON.stringify(stats)).toString('base64')}`

describe('reading the lab', () => {
  it("counts k6's cores from the cpuset the lab's compose file gives it, so a ladder's generator check can't drift from it", () => {
    const compose = readFileSync(new URL('../docker-compose.lab.yml', import.meta.url), 'utf8')
    const [, first, last] = /\n {2}k6:\n(?: {4}.*\n)*? {4}cpuset: "(\d+)-(\d+)"/.exec(compose) ?? []

    expect(Number(last) - Number(first) + 1).toBe(generatorCpus)
  })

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

  it('finds what k6 logged at both edges of the measured part, whatever wraps the console line, with or without a payload', () => {
    const consoleText = [
      `time="2026-11-18T14:30:00Z" level=info msg="${logged('before', 1_700_000_000_000, someStats(10))}" source=console`,
      logged('after', 1_700_000_070_200, someStats(40)),
    ].join('\n')

    expect(JSON.parse(edgeLogged(consoleText, 'before').payload)).toMatchObject({ database: { checkQueries: 10 } })
    expect(edgeLogged(consoleText, 'after')).toMatchObject({ at: 1_700_000_070_200 })
    expect(edgeLogged('keymaker-edge before 1700000000000 \nkeymaker-edge after 1700000070200 ', 'after')).toEqual({ at: 1_700_000_070_200, payload: '' })
    expect(() => edgeLogged('nothing logged', 'after')).toThrow('k6 logged no read from after the measured part')
  })

  it("puts k6's stats reads on Windows' clock by the VM's measured offset, and refuses reads that land outside the run or inside its warm-up", () => {
    const vmAhead = clockOffset(1000, 6100, 1200)
    const run = (beforeAt: number, afterAt: number): ChecksRun => ({
      client: parseK6Summary(
        JSON.stringify({ latencyMs: { med: 1, 'p(99)': 1, 'p(99.9)': 1, max: 1 }, requests: 1, failedRequests: 0, wrongAnswers: 0, dropped: 0 }),
      ),
      before: { at: beforeAt, stats: someStats(0) },
      after: { at: afterAt, stats: someStats(0) },
      startedAt: 10_000,
      endedAt: 90_000,
      stats: undefined,
      serverCpuMicros: undefined,
    })

    expect(vmAhead).toEqual({ offsetMs: 5000, uncertaintyMs: 100 })
    expect(measuredWindow(run(18_000, 93_000), vmAhead)).toEqual({ startedAt: 13_000, endedAt: 88_000 })
    expect(() => measuredWindow(run(18_000, 93_000), { offsetMs: 0, uncertaintyMs: 100 })).toThrow("with the VM's clock 0 ms off Windows'")
    expect(() => measuredWindow(run(16_000, 93_000), vmAhead)).toThrow('past its warm-up')
  })

  it('measures only committed code, letting new session results through but not edits to committed ones', () => {
    expect(
      changesThatBlockTheLab(['?? bench/results/smoke/2026-11-19/session-2.json', ' M bench/results/smoke/2026-11-18/session-1.json', ' M bench/src/lab.ts']),
    ).toEqual([' M bench/results/smoke/2026-11-18/session-1.json', ' M bench/src/lab.ts'])
  })
})
