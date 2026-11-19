import { describe, expect, it } from 'vitest'
import type { Cell, CellResult } from '../src/cell.ts'
import { experiment } from '../src/experiments.ts'
import type { EmptyResult } from '../src/floors.ts'
import type { EmptyTarget, RequestLog } from '../src/k6.ts'
import { climb, kneeReason, type StepReading, stepReading } from '../src/ladder.ts'
import { type Measurer, measureCells, newSession } from '../src/session.ts'
import { cellName, relativeTo, runName, stepName } from '../src/session-rules.ts'
import { smallWorldNames } from '../src/worlds.ts'

const walkOnly = { checkCaches: false, groupMode: 'walk' } as const
const aCell = (world: string, subject: 'allowed' | 'denied', rate = 50): Cell => ({ world, subject, rate, seconds: 70, switches: walkOnly })
const aStep = (p99Ms: number, overrides: Partial<StepReading> = {}): StepReading => ({ notValid: undefined, p99Ms, generatorCores: 0.5, ...overrides })

function aCellResult(cell: Cell, overrides: Partial<CellResult> = {}): CellResult {
  const latency = { p50Ms: 1, p99Ms: 2, meanMs: 1 }
  return {
    cell,
    commit: 'abc123',
    startedAt: '2026-11-19T07:00:00.000Z',
    clock: { offsetMs: 90, uncertaintyMs: 100 },
    labBusyCores: 0.2,
    generatorCores: 0.5,
    clockReference: undefined,
    valid: true,
    client: { p50Ms: 1, p99Ms: 2, p999Ms: 3, maxMs: 9, requests: 3500, failedRequests: 0, wrongAnswers: 0, dropped: 0 },
    service: { checks: 3500, evaluation: latency, queriesPerCheck: 8, poolWait: latency, eventLoopDelay: latency, cache: {}, cpuSeconds: 2, memoryBytes: 1e8 },
    quiet: {
      windowsSamples: 13,
      vmSamples: 13,
      processorPerformanceMean: 120,
      outsideVmMeanPercent: 2,
      outsideVmMaxPercent: 8,
      othersCoresMean: 0.01,
      othersCoresMax: 0.02,
      othersIoMBpsMax: 0.05,
      vmCoresMean: 0.3,
      vmmemCoresMean: 0.35,
      memoryPeakBytes: {},
      noise: [],
    },
    postgres: { cpuSecondsWholeRun: 3, memoryBytes: 2e8, settings: {} },
    ...overrides,
  }
}

const anEmptyResult = (target: EmptyTarget): EmptyResult => {
  const { startedAt, clock, client, quiet } = aCellResult(aCell('direct', 'allowed'))
  return { target, startedAt, clock, valid: true, client, cpuSeconds: 2, cpuPerRequestMs: 0.5, quiet }
}

type Answer = (cell: Cell) => CellResult | undefined

function aMeasurer(answer: Answer) {
  const asked: { name: string; clock: number | undefined; requests: RequestLog }[] = []
  const measurer: Measurer = {
    cell: (cell, name, _dir, clock, requests) => {
      asked.push({ name, clock, requests })
      const counted = answer(cell)
      return Promise.resolve({
        record: {
          name,
          run: { check: cell },
          contaminated: counted === undefined,
          clock: counted?.quiet.processorPerformanceMean,
          attempts: counted === undefined ? [] : [counted],
        },
        counted,
      })
    },
    empty: (target, name) => {
      asked.push({ name, clock: undefined, requests: 'kept' })
      const counted = { ...anEmptyResult(target), valid: target === 'nest' }
      return Promise.resolve({ record: { name, run: { empty: target }, contaminated: false, clock: 90, attempts: [counted] }, counted })
    },
  }
  return { measurer, asked }
}

const aLadderOf = (world: string, subject: 'allowed' | 'denied', rates: number[]) => ({
  ladder: { cell: { world, subject, seconds: 70, switches: walkOnly }, rates },
})
const aSession = (clocks: Record<string, number> = {}) => newSession(experiment('e1'), { next: 2, firstStood: { anchorP50Ms: 0.7, clocks } })

describe('a rate ladder', () => {
  it('calls a step the knee when it is not valid, or when its p99 passes three times the best p99 below it', () => {
    expect(kneeReason(aStep(9), undefined)).toBeUndefined()
    expect(kneeReason(aStep(3), 1)).toBeUndefined()
    expect(kneeReason(aStep(3.1), 1)).toBe('its p99 of 3.100 ms is over 3 times the best p99 below it, 1.000 ms')
    expect(kneeReason(aStep(1, { notValid: '3 dropped iterations' }), 1)).toBe('it was not valid: 3 dropped iterations')
  })

  it('takes the knee from the best p99 of the loaded steps, so a slow first step at an idling clock moves nothing', async () => {
    const readings: Record<number, StepReading> = { 100: aStep(2), 200: aStep(1), 400: aStep(2.9), 800: aStep(3.2), 1600: aStep(9) }
    const asked: number[] = []

    const outcome = await climb([100, 200, 400, 800, 1600], (rate) => {
      asked.push(rate)
      return Promise.resolve(readings[rate])
    })

    expect(outcome).toEqual({
      kind: 'knee',
      rate: 800,
      reason: 'its p99 of 3.200 ms is over 3 times the best p99 below it, 1.000 ms',
      byGenerator: false,
      heldRate: 400,
    })
    expect(asked).toEqual([100, 200, 400, 800])
  })

  it("labels a knee as the generator's when k6 was using nine tenths of its four cores", async () => {
    const outcome = await climb([100, 200], (rate) =>
      Promise.resolve(rate === 100 ? aStep(1) : aStep(1, { notValid: '40 dropped iterations', generatorCores: 3.7 })),
    )

    expect(outcome).toMatchObject({ kind: 'knee', rate: 200, byGenerator: true, heldRate: 100 })
  })

  it('says outright when it reached the top without a knee, and when a step was contaminated', async () => {
    expect(await climb([100, 200], () => Promise.resolve(aStep(1)))).toEqual({ kind: 'top' })
    expect(await climb([100, 200, 400], (rate) => Promise.resolve(rate === 200 ? undefined : aStep(1)))).toEqual({ kind: 'contaminated', rate: 200 })
  })

  it('reads a step whose stats read failed at an edge as not valid', () => {
    const cell = aCell('depth-8', 'denied', 3200)

    expect(stepReading(aCellResult(cell, { service: undefined })).notValid).toBe('a stats read at an edge of the measured part failed')
    expect(stepReading(aCellResult(cell)).notValid).toBeUndefined()
  })

  it('names a ladder and each of its steps by the cell it climbs', () => {
    const { ladder } = aLadderOf('depth-8', 'denied', [100, 200])

    expect(runName({ ladder })).toBe('depth-8-denied-no-caches-no-index-ladder')
    expect(stepName(ladder, 200)).toBe('depth-8-denied-no-caches-no-index-at-200')
  })
})

describe('the cells of a session', () => {
  it('climbs a ladder without per-request logs, holds each step to its own first clock, and records the knee without calling it contamination', async () => {
    const record = aSession({ 'depth-8-denied-no-caches-no-index-at-200': 150, 'depth-1-allowed-no-caches-no-index': 110 })
    const { measurer, asked } = aMeasurer((cell) =>
      aCellResult(cell, cell.rate === 400 ? { valid: false, client: { ...aCellResult(cell).client, dropped: 12 } } : {}),
    )

    expect(
      await measureCells(measurer, record, [aLadderOf('depth-8', 'denied', [100, 200, 400, 800]), { check: aCell('depth-1', 'allowed') }], 'depth-1'),
    ).toBe(true)

    expect(asked).toEqual([
      { name: 'depth-8-denied-no-caches-no-index-at-100', clock: undefined, requests: 'dropped' },
      { name: 'depth-8-denied-no-caches-no-index-at-200', clock: 150, requests: 'dropped' },
      { name: 'depth-8-denied-no-caches-no-index-at-400', clock: undefined, requests: 'dropped' },
      { name: 'depth-1-allowed-no-caches-no-index', clock: 110, requests: 'kept' },
    ])
    expect(record.cells[0]).toMatchObject({
      contaminated: false,
      outcome: { kind: 'knee', rate: 400, reason: 'it was not valid: 12 dropped iterations', byGenerator: false, heldRate: 200 },
    })
    expect(record.problems).toEqual([])
  })

  it('stops at the first contaminated step or cell and sends the session back, running nothing after it', async () => {
    const ladderRecord = aSession()
    const ladder = aMeasurer((cell) => (cell.rate === 200 ? undefined : aCellResult(cell)))

    expect(
      await measureCells(ladder.measurer, ladderRecord, [aLadderOf('depth-8', 'denied', [100, 200, 400]), { check: aCell('depth-1', 'allowed') }], 'depth-1'),
    ).toBe(false)
    expect(ladder.asked.map(({ name }) => name)).toEqual(['depth-8-denied-no-caches-no-index-at-100', 'depth-8-denied-no-caches-no-index-at-200'])
    expect(ladderRecord.problems).toEqual(['depth-8-denied-no-caches-no-index-ladder at 200 a second was contaminated, so the session stopped there'])
    expect(ladderRecord.cells[0]).toMatchObject({ contaminated: true, outcome: { kind: 'contaminated', rate: 200 } })

    const cellRecord = aSession()
    const cells = aMeasurer((cell) => (cell.world === 'depth-2' ? undefined : aCellResult(cell)))

    expect(await measureCells(cells.measurer, cellRecord, [{ check: aCell('depth-2', 'allowed') }, { check: aCell('depth-1', 'allowed') }], 'depth-1')).toBe(
      false,
    )
    expect(cells.asked).toHaveLength(1)
    expect(cellRecord.problems).toEqual(['depth-2-allowed-no-caches-no-index was contaminated, so the session stopped there'])
  })

  it('names the floors that were not valid and goes on to the closing anchor', async () => {
    const record = aSession()
    const { measurer } = aMeasurer((cell) => aCellResult(cell))

    expect(await measureCells(measurer, record, [{ empty: 'nest' }, { empty: 'fastify' }], undefined)).toBe(true)
    expect(record.problems).toEqual(["these floors weren't valid: empty-fastify"])
    expect(record.relative).toBeUndefined()
  })

  it('reads the relative curve from valid cells only, so an invalid reference sets no ratio', async () => {
    const record = aSession()
    const timed = (cell: Cell, p50Ms: number, valid = true) => aCellResult(cell, { valid, client: { ...aCellResult(cell).client, p50Ms, p99Ms: 2 * p50Ms } })
    const { measurer } = aMeasurer((cell) => {
      if (cell.world === 'depth-1') return timed(cell, 1, cell.subject === 'allowed')
      return timed(cell, cell.world === 'depth-8' ? 4 : 9, cell.world === 'depth-8')
    })
    const runs = ['depth-1', 'depth-8', 'depth-16'].flatMap((world) => (['allowed', 'denied'] as const).map((subject) => ({ check: aCell(world, subject) })))

    await measureCells(measurer, record, runs, 'depth-1')

    expect(record.relative).toEqual({ 'depth-1-allowed-no-caches-no-index': { p50: 1, p99: 1 }, 'depth-8-allowed-no-caches-no-index': { p50: 4, p99: 4 } })
  })
})

describe('the relative curve', () => {
  it("reads each cell against the same session's reference cell for its subject, rate and switches", () => {
    const counted = (world: string, subject: 'allowed' | 'denied', p50Ms: number, p99Ms: number) => ({
      name: `${world}-${subject}`,
      cell: aCell(world, subject),
      p50Ms,
      p99Ms,
    })

    expect(relativeTo('depth-1', [counted('depth-1', 'allowed', 2, 4), counted('depth-8', 'allowed', 6, 10), counted('depth-8', 'denied', 7, 12)])).toEqual({
      'depth-1-allowed': { p50: 1, p99: 1 },
      'depth-8-allowed': { p50: 3, p99: 2.5 },
    })
  })
})

describe('E3', () => {
  it('measures six worlds both ways through the index, the walk and the CTE, caches off, each arm against its own depth-1 cell', () => {
    const { runs, relativeTo: reference } = experiment('e3')
    const cells = runs.flatMap((run) => ('check' in run ? [run.check] : []))

    expect(cells).toHaveLength(36)
    expect(new Set(cells.map((cell) => cellName(cell))).size).toBe(36)
    expect(cells.every(({ rate, switches }) => rate === 50 && !switches.checkCaches)).toBe(true)
    expect(cells.filter(({ world }) => world === reference)).toHaveLength(6)
    expect(cells.every(({ world }) => smallWorldNames.includes(world))).toBe(true)
  })
})

describe('E1 and E2', () => {
  it('measure every world both ways at 50 a second, walk only, and ladder three worlds each from 100 to 3,200 a second', () => {
    for (const [name, latencyWorlds, ladderWorlds] of [
      ['e1', 6, ['depth-1', 'depth-8', 'depth-32']],
      ['e2', 9, ['width-1000', 'fan-in-1000', 'members-100000']],
    ] as const) {
      const { runs, relativeTo: reference } = experiment(name)
      const cells = runs.flatMap((run) => ('check' in run ? [run.check] : []))
      const ladders = runs.flatMap((run) => ('ladder' in run ? [run.ladder] : []))

      expect(cells).toHaveLength(latencyWorlds * 2)
      expect(cells.every(({ rate, switches }) => rate === 50 && !switches.checkCaches && switches.groupMode === 'walk')).toBe(true)
      expect([...new Set(ladders.map(({ cell }) => cell.world))]).toEqual(ladderWorlds)
      expect(ladders.every(({ rates }) => rates.join(' ') === '100 200 400 800 1600 3200')).toBe(true)
      expect([...cells.map(({ world }) => world), ...ladders.map(({ cell }) => cell.world)].every((world) => smallWorldNames.includes(world))).toBe(true)
      expect(cells.filter(({ world }) => world === reference).map(({ subject }) => subject)).toEqual(['allowed', 'denied'])
    }
  })
})
