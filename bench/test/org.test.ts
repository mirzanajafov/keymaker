import { describe, expect, it } from 'vitest'
import { hotDocumentBursts, hotDocumentSeconds, hotDocuments, hotFolder, hotWarmUpDocument } from '../k6/keys.ts'
import { hotServer } from '../src/hot.ts'
import { e4Runs, experiment } from '../src/experiments.ts'
import { parseHotSummary } from '../src/k6.ts'
import { cacheGrowthOf } from '../src/org.ts'
import { measureCells, newSession, orgNeedsOf } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'
import { statsSince } from '../src/stats.ts'
import { orgReads, orgSeed, orgWorld } from '../src/worlds.ts'
import { aCellResult, aChurnResult, aHotResult, aMeasurer, anOrgResult, aServiceStats, aWriteResult } from './builders.ts'

const aSession = () => newSession(experiment('e4l'), { next: 1, firstStood: undefined })

describe("E4's cells", () => {
  it('measure org at every quantum and fully consistent, with deduplication on, then each hot cell with deduplication on and off', () => {
    const runs = e4Runs(400)

    expect(runs.map(runName)).toEqual([
      'org-1-fully-consistent',
      'org-1-q100',
      'org-1-q1000',
      'org-1-q5000',
      'org-1-q10000',
      'hot-document',
      'hot-document-no-dedup',
      'hot-folder',
      'hot-folder-no-dedup',
    ])
    expect(runs.flatMap((run) => ('org' in run ? [run.org] : [])).every(({ rate, seconds, dedup }) => rate === 400 && seconds === 70 && dedup)).toBe(true)
  })

  it('draw as many questions as the largest org run asks, warm-up included, and the hot answers only when a hot cell runs', () => {
    expect(orgNeedsOf(e4Runs(400))).toEqual({ questions: 400 * 72, hot: true })
    expect(orgNeedsOf(experiment('e4l').runs)).toEqual({ questions: 3200 * 72, hot: false })
    expect(orgNeedsOf(experiment('e1').runs)).toEqual({ questions: 0, hot: false })
  })

  it('run in a session, and name the org and hot cells whose checks or writes failed', async () => {
    const record = aSession()
    const { measurer, asked } = aMeasurer(
      aCellResult,
      aWriteResult,
      (load) => aChurnResult(load),
      (cell) => anOrgResult(cell, { valid: cell.freshness !== 'fully_consistent' }),
      (cell) => aHotResult(cell, { valid: cell.dedup }),
    )

    expect(await measureCells(measurer, record, e4Runs(400), undefined)).toBe(true)

    expect(asked).toHaveLength(9)
    expect(record.problems).toEqual([
      "these org runs weren't valid: org-1-fully-consistent",
      "these hot cells weren't valid: hot-document-no-dedup, hot-folder-no-dedup",
    ])
  })

  it('ask about the five hottest documents after warming up on the sixth, as the Zipf draw ranks them', () => {
    const { questions } = orgReads(20_000, { users: 200, groups: 50, folders: 100, documents: 1000 })
    const asked = Map.groupBy(questions, ({ document }) => document)
    const hottest = [...asked].sort(([, first], [, second]) => second.length - first.length).map(([document]) => document)

    expect(hottest.slice(0, 6)).toEqual([...hotDocuments, hotWarmUpDocument])
  })

  it('warm up with a burst small enough to drain, then give each hot document a 10 s slot of its own after a lead-in', () => {
    const scenarios = hotDocumentBursts(2000, 200)
    const slots = Object.entries(scenarios).map(([name, { exec, iterations, startTime, maxDuration, gracefulStop }]) => [
      name,
      exec,
      iterations,
      startTime,
      maxDuration,
      gracefulStop,
    ])

    expect(slots).toEqual([
      ['warmUp', 'warmUpHotDocument', 1000, '0ms', '2000ms', '0s'],
      ['burst0', 'askHotDocument', 10_000, '3000ms', '10000ms', '0s'],
      ['burst1', 'askHotDocument', 10_000, '13000ms', '10000ms', '0s'],
      ['burst2', 'askHotDocument', 10_000, '23000ms', '10000ms', '0s'],
      ['burst3', 'askHotDocument', 10_000, '33000ms', '10000ms', '0s'],
      ['burst4', 'askHotDocument', 10_000, '43000ms', '10000ms', '0s'],
    ])
    expect(2000 + hotDocumentSeconds * 1000).toBe(53_000)
  })

  it('serve each hot cell at a 1 s quantum with the caches and the index on, and deduplication as the cell asks', () => {
    expect([true, false].map((dedup) => hotServer({ target: 'folder', dedup }).service.switches)).toEqual([
      { checkCaches: true, groupMode: 'index', checkDedup: true, quantumMs: 1000 },
      { checkCaches: true, groupMode: 'index', checkDedup: false, quantumMs: 1000 },
    ])
  })

  it('pack the hot folder into one of the deepest folders', () => {
    const parents = new Map<string, string>()
    for (const tuple of orgWorld(orgSeed)) {
      if (tuple.objectType === 'document') break
      if (tuple.relation === 'parent') parents.set(tuple.objectId, tuple.subjectId)
    }
    const depthOf = (folder: string): number => {
      const parent = parents.get(folder)
      return parent === undefined ? 1 : 1 + depthOf(parent)
    }

    expect(depthOf(hotFolder)).toBe(Math.max(...[...parents.keys()].map(depthOf)))
  })
})

describe('a hot cell', () => {
  it("reads its checks and each burst's requests and drain time from k6's summary", () => {
    const latencyMs = { med: 2, 'p(99)': 9, 'p(99.9)': 14, max: 30 }
    const summary = { latencyMs, requests: 50_000, failedRequests: 0, wrongAnswers: 0, dropped: 0, bursts: [{ requests: 10_000, drainMs: 1800 }] }

    expect(parseHotSummary(JSON.stringify(summary))).toEqual({
      p50Ms: 2,
      p99Ms: 9,
      p999Ms: 14,
      maxMs: 30,
      requests: 50_000,
      failedRequests: 0,
      wrongAnswers: 0,
      dropped: 0,
      bursts: [{ requests: 10_000, drainMs: 1800 }],
    })
  })
})

describe("an org cell's cache growth", () => {
  const occupancy = (answerEntries: number, sharedReadSubjects: number) => ({
    answerEntries,
    sharedReadEntries: 0,
    sharedReadSubjects,
    sharedReadWeight: sharedReadSubjects,
  })

  it("keeps the heap's change beside each cache's entries, with no ratio between them", () => {
    const before = aServiceStats({ checks: { occupancy: occupancy(1000, 500) }, heapUsedBytes: 5e7 })
    const after = aServiceStats({ checks: { occupancy: occupancy(41_000, 20_500) }, heapUsedBytes: 6e7 })

    expect(cacheGrowthOf(statsSince(before, after))).toEqual({
      occupancy: { after: occupancy(41_000, 20_500), change: occupancy(40_000, 20_000) },
      heapUsedBytes: { after: 6e7, change: 1e7 },
      atCapacity: { answers: false, sharedReads: false },
    })
  })

  it('flags a cache that reached its capacity, since evicted entries still on the heap make its growth meaningless', () => {
    const full = aServiceStats({ checks: { occupancy: occupancy(100_000, 200_000) }, heapUsedBytes: 9e7 })

    expect(cacheGrowthOf(statsSince(full, full)).atCapacity).toEqual({ answers: true, sharedReads: true })
  })
})
