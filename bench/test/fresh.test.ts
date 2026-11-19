import { describe, expect, it } from 'vitest'
import { freshCheckAfter, type OrgAsking, orgQuestionRange } from '../k6/keys.ts'
import { experiment } from '../src/experiments.ts'
import { type OrgClient, parseOrgSummary } from '../src/k6.ts'
import { allowedShareOf, orgNeedsOfCells, orgNotValidBecause, sampledQuestions } from '../src/org.ts'
import { orgScript } from '../src/scripts.ts'
import { orgNeedsOf } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'

const asking: OrgAsking = { rate: 100, freshRate: 10, seconds: 70, warmUpSeconds: 2 }
const freshCell = (freshShare: number) => ({ rate: 100, seconds: 70, freshness: { quantumMs: 1000 }, dedup: true, freshShare })

describe("E5's cells", () => {
  it("measure each share of fresh checks at E4's rate and quantum, then fully consistent checks beside the 50% cell's writes", () => {
    const { runs } = experiment('e5')

    expect(runs.map(runName)).toEqual(['org-1-q1000', 'org-1-q1000-fresh-1', 'org-1-q1000-fresh-10', 'org-1-q1000-fresh-50', 'org-1-fully-consistent-fresh-50'])
    expect(runs.flatMap((run) => ('org' in run ? [run.org] : [])).every(({ rate, seconds, dedup }) => rate === 100 && seconds === 70 && dedup)).toBe(true)
    expect(orgNeedsOf(runs)).toMatchObject({ questions: 100 * 72, hot: false })
  })

  it('send the fresh iterations their own rate out of the cell rate, and refuse a share that leaves no plain checks or a fraction of a check', () => {
    expect(orgScript(freshCell(10), '/reads').settings).toMatchObject({ RATE: '100', FRESH_RATE: '10', WRITES_RATE: '1' })
    expect(orgScript(freshCell(0), '/reads').settings).toMatchObject({ FRESH_RATE: '0' })
    expect(() => orgScript(freshCell(100), '/reads')).toThrow('100% of 100')
    expect(() => orgScript(freshCell(2.5), '/reads')).toThrow('2.5% of 100')
  })
})

describe("an org cell's questions", () => {
  it('split the rate between plain and fresh checks, and give each kind and phase a disjoint part of one list, covering every question drawn', () => {
    const parts = [
      orgQuestionRange(asking, 'plain', 'measured'),
      orgQuestionRange(asking, 'fresh', 'measured'),
      orgQuestionRange(asking, 'plain', 'warmUp'),
      orgQuestionRange(asking, 'fresh', 'warmUp'),
    ]

    expect(parts.map(({ perSecond }) => perSecond)).toEqual([90, 10, 90, 10])
    expect(parts.flatMap(({ from, count }) => Array.from({ length: count }, (_, iteration) => from + iteration))).toEqual(
      Array.from({ length: 100 * 72 }, (_, index) => index),
    )
  })

  it("sample every 50th question, and enough of each kind's measured part to check at least 100 of it, or all of it when it is smaller", () => {
    const counted = (freshShare: number) => {
      const sampled = new Set(sampledQuestions(orgNeedsOfCells([freshCell(freshShare)], false)))
      const inPart = (kind: 'plain' | 'fresh') => {
        const { from, count } = orgQuestionRange({ ...asking, freshRate: freshShare }, kind, 'measured')
        return Array.from({ length: count }, (_, iteration) => from + iteration).filter((index) => sampled.has(index)).length
      }
      return [inPart('plain'), inPart('fresh')]
    }

    expect(counted(1)).toEqual([139, 70])
    expect(counted(10)).toEqual([126, 112])
    expect(counted(50)).toEqual([160, 160])
    expect(sampledQuestions({ questions: 200, ranges: [] })).toEqual([0, 50, 100, 150])
  })

  it("report each kind's allowed share from the oracle's answers over its own measured part", () => {
    const expected = Array.from({ length: 7200 }, (_, index) => (index % 7 === 0 ? index < 6300 : null))

    expect(allowedShareOf({ dir: '/reads', expected }, asking, 'plain')).toBe(1)
    expect(allowedShareOf({ dir: '/reads', expected }, asking, 'fresh')).toBe(0)
  })
})

describe('a fresh iteration', () => {
  it("checks at least as fresh as its own write's zookie, or fully consistent in a fully consistent cell, and sends no check after a failed write", () => {
    const written = JSON.stringify({ writtenAt: 'z1.4567' })

    expect(freshCheckAfter('minimize_latency', 200, written)).toEqual({ mode: 'at_least_as_fresh', zookie: 'z1.4567' })
    expect(freshCheckAfter('fully_consistent', 200, written)).toEqual({ mode: 'fully_consistent' })
    expect(freshCheckAfter('minimize_latency', 503, JSON.stringify({ error: 'unavailable' }))).toBeUndefined()
    expect(freshCheckAfter('minimize_latency', 0, null)).toBeUndefined()
    expect(freshCheckAfter('minimize_latency', 200, JSON.stringify({}))).toBeUndefined()
  })
})

describe("an org cell's validity", () => {
  const latencies = { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40 }
  const fresh = {
    checks: { ...latencies, requests: 700, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
    writes: { ...latencies, requests: 700, failedRequests: 0, dropped: 0 },
  }
  const client: OrgClient = {
    reads: { ...latencies, requests: 6300, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
    writes: { ...latencies, requests: 70, failedRequests: 0, dropped: 0, succeededWholeRun: 72 },
    fresh,
  }

  it('names the fresh iterations apart: their dropped and failed writes, their failed checks, and none sent at all', () => {
    expect(orgNotValidBecause(client, freshCell(10), false)).toBeUndefined()
    expect(
      orgNotValidBecause({ ...client, fresh: { checks: fresh.checks, writes: { ...fresh.writes, dropped: 4, failedRequests: 2 } } }, freshCell(10), false),
    ).toBe('fresh iterations: 2 failed writes, 4 dropped writes')
    expect(orgNotValidBecause({ ...client, fresh: { checks: undefined, writes: { ...fresh.writes, failedRequests: 700 } } }, freshCell(10), false)).toBe(
      'fresh iterations: 700 failed writes, no checks ran',
    )
  })

  it('is not valid when its share asked for fresh iterations and none were recorded', () => {
    expect(orgNotValidBecause({ ...client, fresh: undefined }, freshCell(10), false)).toBe('no fresh iterations ran')
    expect(orgNotValidBecause({ ...client, fresh: undefined }, freshCell(0), false)).toBeUndefined()
  })
})

describe("an org run's k6 summary", () => {
  const latencyMs = { med: 6, 'p(99)': 18, 'p(99.9)': 30, max: 40 }
  const checks = { latencyMs, requests: 6300, failedRequests: 0, wrongAnswers: 0, dropped: 0 }
  const writes = { latencyMs, requests: 70, failedRequests: 0, dropped: 0, succeededWholeRun: 72 }
  const summary = (fresh: unknown) => JSON.stringify({ writes, reads: checks, fresh })

  it('reads the fresh checks and their writes with the dropped iterations, no checks when every write failed, and nothing without fresh writes', () => {
    const freshWrites = { latencyMs, requests: 700, failedRequests: 1, dropped: 3 }
    const noChecks = { ...checks, latencyMs: {}, requests: 0 }

    expect(parseOrgSummary(summary({ checks: { ...checks, requests: 699 }, writes: freshWrites })).fresh).toEqual({
      checks: { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40, requests: 699, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
      writes: { p50Ms: 6, p99Ms: 18, p999Ms: 30, maxMs: 40, requests: 700, failedRequests: 1, dropped: 3 },
    })
    expect(parseOrgSummary(summary({ checks: noChecks, writes: { ...freshWrites, failedRequests: 700 } })).fresh?.checks).toBeUndefined()
    expect(parseOrgSummary(summary({ checks: noChecks, writes: { latencyMs: {}, requests: 0, failedRequests: 0, dropped: 0 } })).fresh).toBeUndefined()
  })
})
