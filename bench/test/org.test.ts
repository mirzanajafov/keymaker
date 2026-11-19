import { describe, expect, it } from 'vitest'
import { hotDocuments, hotFolder, hotWarmUpDocument } from '../k6/keys.ts'
import { e4Runs, experiment } from '../src/experiments.ts'
import { parseHotSummary } from '../src/k6.ts'
import { cacheGrowthOf } from '../src/org.ts'
import { measureCells, newSession, orgNeedsOf } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'
import { statsSince } from '../src/stats.ts'
import { orgSeed, orgWorld } from '../src/worlds.ts'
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

  it('ask about the five hottest documents after warming up on the sixth, and pack the hot folder into one of the deepest folders', () => {
    const parents = new Map<string, string>()
    for (const tuple of orgWorld(orgSeed)) {
      if (tuple.objectType === 'document') break
      if (tuple.relation === 'parent') parents.set(tuple.objectId, tuple.subjectId)
    }
    const depthOf = (folder: string): number => {
      const parent = parents.get(folder)
      return parent === undefined ? 1 : 1 + depthOf(parent)
    }

    expect([...hotDocuments, hotWarmUpDocument]).toEqual(['d_0', 'd_1', 'd_2', 'd_3', 'd_4', 'd_5'])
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

  it('gives the heap it gained over the answers and shared-read subjects the caches gained', () => {
    const before = aServiceStats({ checks: { occupancy: occupancy(1000, 500) }, heapUsedBytes: 5e7 })
    const after = aServiceStats({ checks: { occupancy: occupancy(41_000, 20_500) }, heapUsedBytes: 5e7 + 60_000 * 210 })

    expect(cacheGrowthOf(statsSince(before, after)).heapPerEntryBytes).toBe(210)
  })

  it('has no bytes per entry when the caches gained nothing', () => {
    const stats = aServiceStats({ checks: { occupancy: occupancy(10, 10) }, heapUsedBytes: 5e7 })

    expect(cacheGrowthOf(statsSince(stats, stats)).heapPerEntryBytes).toBeUndefined()
  })
})
