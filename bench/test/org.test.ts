import { describe, expect, it } from 'vitest'
import { hotDocuments, hotFolder, hotWarmUpDocument, type OrgPair } from '../k6/keys.ts'
import { hotDocumentBursts, hotFolderScenarios } from '../k6/schedules.ts'
import { hotNotValidBecause, hotServer } from '../src/hot.ts'
import { experiment } from '../src/experiments.ts'
import { type HotClient, type K6Script, parseHotSummary } from '../src/k6.ts'
import { cacheGrowthOf, oracleQuestionsOf, readsFilesOf, sampledQuestions } from '../src/org.ts'
import { measureCells, newSession, orgNeedsOf } from '../src/session.ts'
import { hotScript } from '../src/scripts.ts'
import { runName } from '../src/session-rules.ts'
import { statsSince } from '../src/stats.ts'
import { orgReads, orgSeed, orgWorld } from '../src/worlds.ts'
import { aCellResult, aChurnResult, aHotResult, aMeasurer, anOrgResult, aServiceStats, aWriteResult } from './builders.ts'

const aSession = () => newSession(experiment('e4l'), { next: 1, firstStood: undefined })

describe("E4's cells", () => {
  it("measure org at every quantum and fully consistent at half of e4l's held rate, with deduplication on, then each hot cell with deduplication on and off", () => {
    const { runs } = experiment('e4')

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
    expect(runs.flatMap((run) => ('org' in run ? [run.org] : [])).every(({ rate, seconds, dedup }) => rate === 100 && seconds === 70 && dedup)).toBe(true)
  })

  it('draw as many questions as the largest org run asks, warm-up included, lay them out by each org cell, and add the hot answers only when a hot cell runs', () => {
    const asking = (rate: number) => ({ rate, freshRate: 0, seconds: 70, warmUpSeconds: 2 })

    expect(orgNeedsOf(experiment('e4').runs)).toEqual({ questions: 100 * 72, askings: Array.from({ length: 5 }, () => asking(100)), hot: true })
    expect(orgNeedsOf(experiment('e4l').runs)).toEqual({ questions: 3200 * 72, askings: [100, 200, 400, 800, 1600, 3200].map(asking), hot: false })
    expect(orgNeedsOf(experiment('e1').runs)).toEqual({ questions: 0, askings: [], hot: false })
  })

  it('sample every 50th of e4l and E4 questions and nothing more, as before fresh checks, since every measured part they ask is long', () => {
    expect(sampledQuestions(orgNeedsOf(experiment('e4l').runs))).toEqual(Array.from({ length: (3200 * 72) / 50 }, (_, sample) => sample * 50))
    expect(sampledQuestions(orgNeedsOf(experiment('e4').runs))).toEqual(Array.from({ length: (100 * 72) / 50 }, (_, sample) => sample * 50))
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

    expect(await measureCells(measurer, record, experiment('e4').runs, undefined)).toBe(true)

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

  const scheduleOf = ({ warmUpSeconds, seconds }: K6Script) => ({ warmUpMs: warmUpSeconds * 1000, measuredMs: seconds * 1000 })

  it('warm the hot document up with a burst that has its 2 s to drain, then give each hot document a 12.8 s slot after a 1 s lead-in, the last one ending with the measured part', () => {
    const bursts = hotDocumentBursts(scheduleOf(hotScript({ target: 'document', dedup: true }, '/reads')))

    expect(
      Object.entries(bursts).map(([name, { exec, iterations, startMs, maxDurationMs, gracefulStopMs, env }]) => [
        name,
        exec,
        iterations,
        startMs,
        maxDurationMs,
        gracefulStopMs,
        env,
      ]),
    ).toEqual([
      ['warmUp', 'warmUpHotDocument', 1000, 0, 2000, 0, {}],
      ['burst0', 'askHotDocument', 2000, 3000, 12_800, 0, { HOT_BURST: '0' }],
      ['burst1', 'askHotDocument', 2000, 15_800, 12_800, 0, { HOT_BURST: '1' }],
      ['burst2', 'askHotDocument', 2000, 28_600, 12_800, 0, { HOT_BURST: '2' }],
      ['burst3', 'askHotDocument', 2000, 41_400, 12_800, 0, { HOT_BURST: '3' }],
      ['burst4', 'askHotDocument', 2000, 54_200, 12_800, 0, { HOT_BURST: '4' }],
    ])
    expect(Object.values(bursts).map(({ tags }) => tags.phase)).toEqual(['warmUp', ...hotDocuments.map(() => 'measured')])
  })

  it('give the hot folder its own 10 s for the two warm-up batches to drain, then send one batch a second for the measured 70 s', () => {
    const folder = hotScript({ target: 'folder', dedup: true }, '/reads')

    expect(hotFolderScenarios(scheduleOf(folder), Number(folder.settings.RATE))).toEqual({
      warmUp: {
        executor: 'burst',
        exec: 'askHotFolder',
        vus: 2,
        iterations: 2,
        startMs: 0,
        maxDurationMs: 10_000,
        gracefulStopMs: 0,
        env: {},
        tags: { phase: 'warmUp' },
      },
      measured: { executor: 'arrivals', exec: 'askHotFolder', rate: 1, vus: 10, startMs: 10_000, durationMs: 70_000, tags: { phase: 'measured' } },
    })
  })

  it("ask the oracle every 50th user of each hot document's burst, and the folder's view for each measured batch's user", () => {
    const plan = { pairs: [], sampled: [], writerFolders: [], hot: true }
    const asked = oracleQuestionsOf(plan)
    const files = readsFilesOf(
      plan,
      asked.map(() => true),
    )

    expect(files).toMatchObject({
      'hot-document': hotDocuments.map(() => Array.from({ length: 40 }, () => true)),
      'hot-folder': Array.from({ length: 70 }, () => true),
    })
    expect(asked.at(-1)).toEqual({ resource: `folder:${hotFolder}`, permission: 'view', subject: 'user:u_69' })
  })

  it("write each sampled answer at its question's place, false as false and null where none was sampled, with the hot answers right after, and refuse a short answer list", () => {
    const pairs = Array.from({ length: 120 }, (_, n): OrgPair => [`d_${String(n)}`, `u_${String(n)}`])
    const plan = { pairs, sampled: [0, 3, 50, 100], writerFolders: [], hot: true }
    const hotAnswers = Array.from({ length: 270 }, (_, n) => n % 3 === 0)
    const files = readsFilesOf(plan, [true, false, false, true, ...hotAnswers])

    expect(files.expected.flatMap((answer, index) => (answer === null ? [] : [[index, answer]]))).toEqual([
      [0, true],
      [3, false],
      [50, false],
      [100, true],
    ])
    expect(files).toMatchObject({
      'hot-document': hotDocuments.map((_, document) => hotAnswers.slice(document * 40, (document + 1) * 40)),
      'hot-folder': hotAnswers.slice(200),
    })
    expect(() => readsFilesOf(plan, [true, false, ...hotAnswers])).toThrow('the oracle answered 272 questions, where 4 sampled and 270 hot ones were asked')
  })

  it('serve each hot cell at a 1 s quantum with the caches and the index on, and deduplication as the cell asks', () => {
    expect([true, false].map((dedup) => hotServer({ target: 'folder', dedup }))).toEqual([
      { service: { world: 'org-1', switches: { checkCaches: true, groupMode: 'index', checkDedup: true, quantumMs: 1000 } } },
      { service: { world: 'org-1', switches: { checkCaches: true, groupMode: 'index', checkDedup: false, quantumMs: 1000 } } },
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
  const aClient = (overrides: Partial<HotClient> = {}): HotClient => ({
    p50Ms: 2,
    p99Ms: 9,
    p999Ms: 14,
    maxMs: 30,
    requests: 50_000,
    failedRequests: 0,
    wrongAnswers: 0,
    dropped: 0,
    warmUp: { requests: 1000, drainMs: 400 },
    bursts: Array.from({ length: 5 }, () => ({ requests: 2000, drainMs: 1800 })),
    ...overrides,
  })

  it('is valid when its warm-up drained, every burst finished and nothing failed, dropped or went unread', () => {
    expect(hotNotValidBecause(aClient(), 'document', false)).toBeUndefined()
    expect(hotNotValidBecause(aClient({ warmUp: { requests: 400, drainMs: 900 }, bursts: [] }), 'folder', false)).toBeUndefined()
  })

  it('names each reason it is not', () => {
    const unfinished = [
      { requests: 2000, drainMs: 1800 },
      { requests: 1800, drainMs: 12_800 },
    ]

    expect(hotNotValidBecause(aClient({ warmUp: { requests: 999, drainMs: 2000 } }), 'document', false)).toBe('the warm-up drained 999 of its 1000 checks')
    expect(hotNotValidBecause(aClient({ warmUp: { requests: 200, drainMs: 2000 }, bursts: [] }), 'folder', false)).toBe(
      'the warm-up drained 200 of its 400 checks',
    )
    expect(hotNotValidBecause(aClient({ bursts: unfinished }), 'document', false)).toBe("1 of 2 bursts didn't finish")
    expect(hotNotValidBecause(aClient({ failedRequests: 3, dropped: 2 }), 'folder', true)).toBe(
      '2 dropped iterations, 3 failed requests, a stats read at an edge of the measured part failed',
    )
  })

  it("reads its checks and each burst's requests and drain time from k6's summary", () => {
    const latencyMs = { med: 2, 'p(99)': 9, 'p(99.9)': 14, max: 30 }
    const summary = {
      latencyMs,
      requests: 50_000,
      failedRequests: 0,
      wrongAnswers: 0,
      dropped: 0,
      warmUp: { requests: 1000, drainMs: 400 },
      bursts: [{ requests: 2000, drainMs: 1800 }],
    }

    expect(parseHotSummary(JSON.stringify(summary))).toEqual({
      p50Ms: 2,
      p99Ms: 9,
      p999Ms: 14,
      maxMs: 30,
      requests: 50_000,
      failedRequests: 0,
      wrongAnswers: 0,
      dropped: 0,
      warmUp: { requests: 1000, drainMs: 400 },
      bursts: [{ requests: 2000, drainMs: 1800 }],
    })
  })
})

describe("an org cell's cache growth", () => {
  const occupancy = (answerEntries: number, sharedReadSubjects: number, evictions = { answerEvictions: 0, sharedReadEvictions: 0 }) => ({
    answerEntries,
    sharedReadEntries: 0,
    sharedReadSubjects,
    sharedReadWeight: sharedReadSubjects,
    ...evictions,
  })

  it("keeps the heap's change beside each cache's entries, with no ratio between them", () => {
    const before = aServiceStats({ checks: { occupancy: occupancy(1000, 500) }, heapUsedBytes: 5e7 })
    const after = aServiceStats({ checks: { occupancy: occupancy(41_000, 20_500) }, heapUsedBytes: 6e7 })

    expect(cacheGrowthOf(statsSince(before, after))).toEqual({
      occupancy: { after: occupancy(41_000, 20_500), change: occupancy(40_000, 20_000) },
      heapUsedBytes: { after: 6e7, change: 1e7 },
      evicted: { answers: false, sharedReads: false },
    })
  })

  it('flags a cache that evicted during the run, since evicted entries still on the heap make its growth meaningless', () => {
    const before = aServiceStats({ checks: { occupancy: occupancy(99_000, 199_000, { answerEvictions: 10, sharedReadEvictions: 5 }) }, heapUsedBytes: 9e7 })
    const answersEvicted = aServiceStats({
      checks: { occupancy: occupancy(100_000, 199_990, { answerEvictions: 400, sharedReadEvictions: 5 }) },
      heapUsedBytes: 9e7,
    })

    expect(cacheGrowthOf(statsSince(before, answersEvicted)).evicted).toEqual({ answers: true, sharedReads: false })
  })
})
