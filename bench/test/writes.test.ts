import { Histogram } from '@keymaker/service/stats/histogram'
import { describe, expect, it } from 'vitest'
import { writeTimedOut, writeUpdates } from '../k6/keys.ts'
import { experiment } from '../src/experiments.ts'
import { parseWriteSummary, writeEdges } from '../src/k6.ts'
import { measureCells, newSession } from '../src/session.ts'
import { writesNotValidBecause } from '../src/stage.ts'
import { runName } from '../src/session-rules.ts'
import { latencyOf } from '../src/stats.ts'
import { serviceDuring, writePoolSize } from '../src/writes.ts'
import { aCellResult, aMeasurer, aServiceStats, aWriteResult } from './builders.ts'

const latencyMs = { med: 2, 'p(99)': 6, 'p(99.9)': 9, max: 20 }

describe('the write load', () => {
  it("reads a write run's summary, with the checks only when some ran beside the writes", () => {
    const writes = { latencyMs, requests: 28_000, failedRequests: 0, timedOut: 0, dropped: 0, succeededWholeRun: 28_900 }
    const noReads = { latencyMs: {}, requests: 0, failedRequests: 0, wrongAnswers: 0, dropped: 0 }

    expect(parseWriteSummary(JSON.stringify({ writes, reads: noReads }))).toEqual({
      writes: { p50Ms: 2, p99Ms: 6, p999Ms: 9, maxMs: 20, requests: 28_000, failedRequests: 0, timedOut: 0, dropped: 0, succeededWholeRun: 28_900 },
      reads: undefined,
    })
    expect(parseWriteSummary(JSON.stringify({ writes, reads: { ...noReads, latencyMs, requests: 7000 } })).reads).toEqual({
      p50Ms: 2,
      p99Ms: 6,
      p999Ms: 9,
      maxMs: 20,
      requests: 7000,
      failedRequests: 0,
      wrongAnswers: 0,
      dropped: 0,
    })
    expect(() => parseWriteSummary(JSON.stringify({ writes: { ...writes, succeededWholeRun: undefined }, reads: noReads }))).toThrow(
      "k6's summary has no number succeededWholeRun",
    )
  })

  it("takes scheme A's CPU and pool waits from what changed between its two edges, in order, and the B prototype's CPU alone", () => {
    const histogramOf = (waitsMs: number[]) => {
      const histogram = new Histogram()
      for (const ms of waitsMs) histogram.record(ms)
      return histogram.snapshot()
    }
    const edge = (at: number, cpuMicros: number, waitsMs: number[]) => ({
      at,
      payload: JSON.stringify(aServiceStats({ database: { poolWait: histogramOf(waitsMs) }, cpuMicros })),
    })
    const before = edge(1, 1000, [0.02, 0.02, 0.02])
    const after = edge(2, 9000, [0.02, 0.02, 0.02, 4, 4, 4, 4])

    const service = serviceDuring(writeEdges('a', before, after))
    const poolWait = service?.scheme === 'a' ? service.poolWait : undefined
    expect(service?.cpuSeconds).toBe(0.008)
    expect([poolWait?.p50Ms, poolWait?.p99Ms]).toEqual([latencyOf(histogramOf([4])).p50Ms, latencyOf(histogramOf([4])).p99Ms])
    expect(poolWait?.meanMs).toBeCloseTo(4)
    expect(serviceDuring(writeEdges('a', before, { at: 2, payload: '' }))).toBeUndefined()
    expect(serviceDuring(writeEdges('b', { at: 1, payload: '{"cpuMicros":100}' }, { at: 2, payload: '{"cpuMicros":800}' }))).toEqual({
      scheme: 'b',
      cpuSeconds: 0.0007,
    })
    expect(() => writeEdges('a', { at: 1, payload: '{"cpuMicros":700}' }, after)).toThrow("the service's stats read back as")
  })

  it("counts a write the service ended at its own deadline as timed out, by the service's status and code, and nothing else", () => {
    const timedOut = (code: string) => JSON.stringify({ code, message: 'a query ran past the 5000 ms statement timeout' })

    expect(writeTimedOut(504, timedOut('deadline_exceeded'))).toBe(true)
    expect(writeTimedOut(504, JSON.stringify({ code: 'deadline_exceeded', message: 'the check ran past its 5000 ms deadline' }))).toBe(true)
    expect(writeTimedOut(504, timedOut('unavailable'))).toBe(false)
    expect(writeTimedOut(503, JSON.stringify({ code: 'unavailable', message: 'the database is gone' }))).toBe(false)
    expect(writeTimedOut(500, JSON.stringify({ code: 'internal', message: 'internal error' }))).toBe(false)
    expect(writeTimedOut(504, '<html>gateway timeout</html>')).toBe(false)
    expect(writeTimedOut(0, null)).toBe(false)
    expect(writeTimedOut(200, JSON.stringify({ writtenAt: 'z1.4567' }))).toBe(false)
  })

  it('reports timed-out writes apart from failed ones, and lets only failed or dropped writes make a run not valid', () => {
    const summary = (failedRequests: number, timedOut: number) =>
      parseWriteSummary(
        JSON.stringify({ writes: { latencyMs, requests: 6456, failedRequests, timedOut, dropped: 0, succeededWholeRun: 6618 }, reads: { requests: 0 } }),
      ).writes

    expect(summary(0, 7)).toMatchObject({ failedRequests: 0, timedOut: 7 })
    expect(writesNotValidBecause(summary(0, 7))).toBeUndefined()
    expect(writesNotValidBecause(summary(2, 7))).toBe('2 failed writes')
  })

  it('gives every writer keys of its own and alternates touching and deleting them, so no two writes ever conflict', () => {
    expect(writeUpdates(3, 2, false)).toEqual([
      { op: 'touch', tuple: 'document:written-3#viewer@user:writer-0' },
      { op: 'touch', tuple: 'document:written-3#viewer@user:writer-1' },
    ])
    expect(writeUpdates(3, 2, true).map(({ op }) => op)).toEqual(['delete', 'delete'])
    expect(writeUpdates(4, 100, false).map(({ tuple }) => tuple)).not.toContain('document:written-3#viewer@user:writer-0')
    expect(writeUpdates(4, 100, false)).toHaveLength(100)
  })

  it('names a write run by its scheme, its writers, its tuples per write and the checks beside it', () => {
    expect(runName({ write: { scheme: 'a', writers: 16, tuplesPerWrite: 10, seconds: 70 } })).toBe('write-16x10')
    expect(runName({ write: { scheme: 'a', writers: 16, tuplesPerWrite: 10, seconds: 70, readsRate: 100 } })).toBe('write-16x10-reads-100')
    expect(runName({ write: { scheme: 'b', writers: 16, tuplesPerWrite: 10, seconds: 70 } })).toBe('write-b-16x10')
  })
})

describe('E6', () => {
  it('climbs both schemes from 1 writer to as many as their pools hold at 1, 10 and 100 tuples a write, and scheme A again at 10 with checks at 100 a second beside it', () => {
    const loads = experiment('e6').runs.flatMap((run) => ('write' in run ? [run.write] : []))
    const ladder = [1, 10, 100].flatMap((tuples) => [1, 2, 4, 16, 64].map((writers) => `${String(writers)}x${String(tuples)}`))
    const shape = ({ writers, tuplesPerWrite }: { writers: number; tuplesPerWrite: number }) => `${String(writers)}x${String(tuplesPerWrite)}`

    expect(loads).toHaveLength(35)
    expect(new Set(loads.map((load) => runName({ write: load }))).size).toBe(35)
    expect(loads.filter((load) => load.scheme === 'a' && load.readsRate === undefined).map(shape)).toEqual(ladder)
    expect(loads.filter((load) => load.scheme === 'b').map(shape)).toEqual(ladder)
    expect(loads.filter((load) => load.scheme === 'a' && load.readsRate === 100).map(shape)).toEqual(
      [1, 2, 4, 16, 64].map((writers) => `${String(writers)}x10`),
    )
    expect(loads.every(({ seconds }) => seconds === 70)).toBe(true)
    expect(Math.max(...loads.map(({ writers }) => writers))).toBe(writePoolSize)
  })

  it('names the write runs that were not valid and sends the session back, without stopping it', async () => {
    const record = newSession(experiment('e6'), { next: 2, firstStood: undefined })
    const { measurer, asked } = aMeasurer(
      (cell) => aCellResult(cell),
      (load) => ({ ...aWriteResult(load), valid: load.writers !== 4 }),
    )
    const runs = [4, 16].map((writers) => ({ write: { scheme: 'a' as const, writers, tuplesPerWrite: 10, seconds: 70 } }))

    expect(await measureCells(measurer, record, runs, undefined)).toBe(true)
    expect(asked).toHaveLength(2)
    expect(record.problems).toEqual(["these write runs weren't valid: write-4x10"])
  })

  it('holds each write run to its own first clock, and stops the session at a contaminated one', async () => {
    const record = newSession(experiment('e6'), { next: 2, firstStood: { anchorP50Ms: 0.7, clocks: { 'write-4x10': 160 } } })
    const { measurer, asked } = aMeasurer(
      (cell) => aCellResult(cell),
      (load) => (load.writers === 16 ? undefined : aWriteResult(load)),
    )
    const runs = [4, 1, 16, 64].map((writers) => ({ write: { scheme: 'a' as const, writers, tuplesPerWrite: 10, seconds: 70 } }))

    expect(await measureCells(measurer, record, runs, undefined)).toBe(false)
    expect(asked.map(({ name, clock }) => [name, clock])).toEqual([
      ['write-4x10', 160],
      ['write-1x10', undefined],
      ['write-16x10', undefined],
    ])
    expect(record.problems).toEqual(['write-16x10 was contaminated, so the session stopped there'])
  })
})
