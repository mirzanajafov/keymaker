import { describe, expect, it } from 'vitest'
import { type OrgAsking, orgQuestionAt } from '../k6/keys.ts'
import { experiment } from '../src/experiments.ts'
import { type OrgClient, parseOrgSummary } from '../src/k6.ts'
import { allowedShareOf, orgNotValidBecause } from '../src/org.ts'
import { orgScript } from '../src/scripts.ts'
import { orgNeedsOf } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'

const asking: OrgAsking = { rate: 100, freshRate: 10, seconds: 70, warmUpSeconds: 2 }

describe("E5's cells", () => {
  it("measure each share of fresh checks at E4's rate and quantum, then fully consistent checks beside the 50% cell's writes", () => {
    const { runs } = experiment('e5')

    expect(runs.map(runName)).toEqual(['org-1-q1000', 'org-1-q1000-fresh-1', 'org-1-q1000-fresh-10', 'org-1-q1000-fresh-50', 'org-1-fully-consistent-fresh-50'])
    expect(runs.flatMap((run) => ('org' in run ? [run.org] : [])).every(({ rate, seconds, dedup }) => rate === 100 && seconds === 70 && dedup)).toBe(true)
    expect(orgNeedsOf(runs)).toEqual({ questions: 100 * 72, hot: false })
  })

  it('send the fresh iterations their own rate out of the cell rate, and refuse a share that leaves no plain checks or a fraction of a check', () => {
    const cell = { rate: 100, seconds: 70, freshness: { quantumMs: 1000 }, dedup: true, freshShare: 10 }

    expect(orgScript(cell, '/reads').settings).toMatchObject({ RATE: '100', FRESH_RATE: '10', WRITES_RATE: '1' })
    expect(orgScript({ ...cell, freshShare: 0 }, '/reads').settings).toMatchObject({ FRESH_RATE: '0' })
    expect(() => orgScript({ ...cell, freshShare: 100 }, '/reads')).toThrow('100% of 100')
    expect(() => orgScript({ ...cell, freshShare: 2.5 }, '/reads')).toThrow('2.5% of 100')
  })
})

describe("an org cell's questions", () => {
  it('give plain and fresh checks disjoint parts of one list, measured part first, covering every question drawn', () => {
    const indices = (kind: 'plain' | 'fresh', phase: 'measured' | 'warmUp', count: number) =>
      Array.from({ length: count }, (_, iteration) => orgQuestionAt(asking, kind, phase, iteration))
    const asked = [
      ...indices('plain', 'measured', 90 * 70),
      ...indices('fresh', 'measured', 10 * 70),
      ...indices('plain', 'warmUp', 90 * 2),
      ...indices('fresh', 'warmUp', 10 * 2),
    ]

    expect(asked).toEqual(Array.from({ length: 100 * 72 }, (_, index) => index))
  })

  it("report each kind's allowed share from the oracle's answers over its own measured part", () => {
    const expected = Array.from({ length: 144 }, (_, sample) => sample < 126)

    expect(allowedShareOf({ dir: '/reads', expected }, asking, 'plain')).toBe(1)
    expect(allowedShareOf({ dir: '/reads', expected }, asking, 'fresh')).toBe(0)
  })
})

describe("an org cell's validity", () => {
  const latencies = { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40 }
  const fresh = {
    checks: { ...latencies, requests: 700, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
    writes: { ...latencies, requests: 700, failedRequests: 0 },
  }
  const client: OrgClient = {
    reads: { ...latencies, requests: 6300, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
    writes: { ...latencies, requests: 70, failedRequests: 0, dropped: 0, succeededWholeRun: 72 },
    fresh,
  }

  it('counts the fresh iterations, naming their failed writes and dropped checks apart from the plain ones', () => {
    const failing = { checks: { ...fresh.checks, dropped: 4 }, writes: { ...fresh.writes, failedRequests: 2 } }

    expect(orgNotValidBecause(client, false)).toBeUndefined()
    expect(orgNotValidBecause({ ...client, fresh: failing }, false)).toBe('fresh iterations: 4 dropped iterations, 2 failed writes')
  })
})

describe("an org run's k6 summary", () => {
  const latencyMs = { med: 6, 'p(99)': 18, 'p(99.9)': 30, max: 40 }
  const checks = { latencyMs, requests: 6300, failedRequests: 0, wrongAnswers: 0, dropped: 0 }
  const writes = { latencyMs, requests: 70, failedRequests: 0, dropped: 0, succeededWholeRun: 72 }

  it('reads the fresh checks and their writes when the cell had fresh iterations, and none when it had no fresh writes', () => {
    const fresh = { checks: { ...checks, requests: 700 }, writes: { latencyMs, requests: 700, failedRequests: 1 } }
    const none = { checks: { ...checks, requests: 0 }, writes: { latencyMs: {}, requests: 0, failedRequests: 0 } }

    expect(parseOrgSummary(JSON.stringify({ writes, reads: checks, fresh })).fresh).toEqual({
      checks: { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40, requests: 700, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
      writes: { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40, requests: 700, failedRequests: 1 },
    })
    expect(parseOrgSummary(JSON.stringify({ writes, reads: checks, fresh: none })).fresh).toBeUndefined()
  })
})
