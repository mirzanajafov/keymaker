import { Histogram } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { describe, expect, it } from 'vitest'
import { writeUpdates } from '../k6/keys.ts'
import { experiment } from '../src/experiments.ts'
import { parseWriteSummary, serverRead } from '../src/k6.ts'
import { measureCells, newSession } from '../src/session.ts'
import { runName } from '../src/session-rules.ts'
import { writePoolSize } from '../src/writes.ts'
import { aCellResult, aMeasurer, aWriteResult } from './builders.ts'

const latencyMs = { med: 2, 'p(99)': 6, 'p(99.9)': 9, max: 20 }

describe('the write load', () => {
  it("reads a write run's summary, with the checks only when some ran beside the writes", () => {
    const writes = { latencyMs, requests: 28_000, failedRequests: 0, succeededWholeRun: 28_900 }
    const noReads = { latencyMs: {}, requests: 0, failedRequests: 0, wrongAnswers: 0, dropped: 0 }

    expect(parseWriteSummary(JSON.stringify({ writes, reads: noReads }))).toEqual({
      writes: { p50Ms: 2, p99Ms: 6, p999Ms: 9, maxMs: 20, requests: 28_000, failedRequests: 0, succeededWholeRun: 28_900 },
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

  it("reads the service's CPU and pool waits at a scheme A run's edges, the B prototype's CPU alone, and nothing from an edge that wasn't read", () => {
    const empty = new Histogram().snapshot()
    const waits = new Histogram()
    for (const ms of [0.02, 0.03, 4]) waits.record(ms)
    const stats: ServiceStats = {
      checks: { evaluation: empty, cache: {} },
      database: { checkQueries: 0, poolWait: waits.snapshot() },
      eventLoopDelay: empty,
      cpuMicros: 9000,
    }

    expect(serverRead('a', { at: 5, payload: JSON.stringify(stats) })).toEqual({ at: 5, cpuMicros: 9000, poolWait: waits.snapshot() })
    expect(serverRead('b', { at: 5, payload: JSON.stringify({ cpuMicros: 700 }) })).toEqual({ at: 5, cpuMicros: 700, poolWait: undefined })
    expect(serverRead('a', { at: 5, payload: '' })).toEqual({ at: 5, cpuMicros: undefined, poolWait: undefined })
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
