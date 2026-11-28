import { readFileSync } from 'node:fs'
import { evaluate } from '@keymaker/proof/reference'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { Histogram, type HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { Tuple } from '@keymaker/service/store/tuples'
import type { Cell, CellResult, SpiceDbSummary } from '../src/cell.ts'
import type { ChurnResult } from '../src/churn.ts'
import type { EmptyResult } from '../src/floors.ts'
import type { HotResult } from '../src/hot.ts'
import type { ChurnLoad, EmptyTarget, HotCell, OrgCell, RequestLog, WriteLoad } from '../src/k6.ts'
import type { OrgResult } from '../src/org.ts'
import type { ContainerMemory } from '../src/quiet.ts'
import type { Measurer } from '../src/session.ts'
import type { WriteResult } from '../src/writes.ts'

export const walkOnly = { checkCaches: false, groupMode: 'walk' } as const

export const documentsSchema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))

export function referenceAnswers(tuples: Iterable<Tuple>): (document: string, relation: string, user: string) => boolean {
  const model = evaluate(documentsSchema, [...tuples])
  return (document, relation, user) => model.allows('document', document, relation, { type: 'user', id: user, relation: '' })
}

export interface StatsOverrides {
  checks?: Partial<ServiceStats['checks']>
  database?: Partial<ServiceStats['database']>
  groupIndex?: Partial<ServiceStats['groupIndex']>
  checkSnapshots?: Partial<ServiceStats['checkSnapshots']>
  eventLoopDelay?: HistogramSnapshot
  cpuMicros?: number
  heapUsedBytes?: number
}

export function aServiceStats(overrides: StatsOverrides = {}): ServiceStats {
  const empty = new Histogram().snapshot()
  const none = { window: 0, head: 0, zookie: 0, exact: 0, horizon: 0 }
  return {
    checks: {
      evaluation: empty,
      cache: {},
      occupancy: { answerEntries: 0, sharedReadEntries: 0, sharedReadSubjects: 0, sharedReadWeight: 0, answerEvictions: 0, sharedReadEvictions: 0 },
      ...overrides.checks,
    },
    database: { checkQueries: 0, poolWait: empty, ...overrides.database },
    groupIndex: {
      apply: { member: empty, nest: empty, unnest: empty },
      lag: empty,
      lagsBelowZero: 0,
      entries: { memberships: 0, descendantPairs: 0, history: 0 },
      builtInMs: 0,
      ...overrides.groupIndex,
    },
    checkSnapshots: { minimize_latency: none, fully_consistent: none, at_least_as_fresh: none, at_exact_snapshot: none, ...overrides.checkSnapshots },
    eventLoopDelay: overrides.eventLoopDelay ?? empty,
    cpuMicros: overrides.cpuMicros ?? 0,
    heapUsedBytes: overrides.heapUsedBytes ?? 0,
  }
}

export const aCell = (world: string, subject: 'allowed' | 'denied', rate = 50): Cell => ({ world, subject, rate, seconds: 70, switches: walkOnly })

export const anOrgCell = (overrides: Partial<OrgCell> = {}): OrgCell => ({
  rate: 100,
  seconds: 70,
  freshness: { quantumMs: 1000 },
  dedup: true,
  freshShare: 0,
  settleMs: 200,
  ...overrides,
})

export function aSpiceDbSummary(): SpiceDbSummary {
  const pool = { acquires: 7000, emptyAcquires: 0, emptyAcquireWaitMs: 0, acquired: { before: 0, after: 0 }, maxConns: { before: 10, after: 10 } }
  return {
    cpuSeconds: 3,
    checks: 3500,
    dispatches: 7000,
    dispatchCache: { hits: 0, misses: 0 },
    datastoreQueries: 7000,
    gcRuns: 0,
    reflectionsStarted: 0,
    pools: { read: pool, write: { ...pool, acquires: 0 } },
    memoryBytes: 5e7,
    environment: { SPICEDB_DATASTORE_REVISION_QUANTIZATION_INTERVAL: '1000ms', SPICEDB_DISPATCH_CACHE_ENABLED: 'false' },
  }
}

export const aGeneratorMemory = (overrides: Partial<ContainerMemory> = {}): ContainerMemory => ({
  limitBytes: 3 * 2 ** 30,
  anonPeakBytes: 600 * 2 ** 20,
  peakSinceStartBytes: 700 * 2 ** 20,
  limitHits: 0,
  ooms: 0,
  oomKills: 0,
  fullStallUsec: 0,
  ...overrides,
})

export function aCellResult(cell: Cell, overrides: Partial<CellResult> = {}): CellResult {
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
    spiceDb: undefined,
    quiet: {
      measuredMs: 70_000,
      windowsSamples: 13,
      vmSamples: 13,
      processorPerformanceMean: 120,
      outsideVmMeanPercent: 2,
      outsideVmMaxPercent: 8,
      othersCoresMean: 0.01,
      othersCoresMax: 0.02,
      othersVanishedSamples: 0,
      unattributedCoresMean: 0.03,
      unattributedCoresMax: 0.06,
      othersIoMBpsMax: 0.05,
      vmCoresMean: 0.3,
      vmmemCoresMean: 0.35,
      memoryPeakBytes: {},
      generatorMemory: aGeneratorMemory(),
      noise: [],
    },
    postgres: { cpuSecondsWholeRun: 3, memoryBytes: 2e8, settings: {} },
    ...overrides,
  }
}

export function anEmptyResult(target: EmptyTarget): EmptyResult {
  const { startedAt, clock, client, quiet } = aCellResult(aCell('direct', 'allowed'))
  return { target, startedAt, clock, valid: true, client, cpuSeconds: 2, cpuPerRequestMs: 0.5, quiet }
}

export function aWriteResult(cell: WriteLoad): WriteResult {
  const { commit, startedAt, clock, quiet } = aCellResult(aCell('depth-8', 'allowed'))
  return {
    cell,
    commit,
    startedAt,
    clock,
    labBusyCores: 1.2,
    generatorCores: 0.4,
    clockReference: undefined,
    valid: true,
    writes: { p50Ms: 2, p99Ms: 6, p999Ms: 9, maxMs: 20, perSecond: 400, requests: 28_000, failedRequests: 0, timedOut: 0, timedOutShare: 0 },
    reads: undefined,
    wal: { bytes: 4e7, flushes: 20_000, flushesPerWrite: 0.7 },
    service: cell.scheme === 'a' ? { scheme: 'a', cpuSeconds: 30, poolWait: { p50Ms: 0.03, p99Ms: 0.2, meanMs: 0.05 } } : { scheme: 'b', cpuSeconds: 30 },
    serverMemoryBytes: 1.3e8,
    quiet,
    postgres: { cpuSecondsWholeRun: 40, memoryBytes: 1.1e8 },
  }
}

export function aChurnResult(load: ChurnLoad, overrides: Partial<ChurnResult> = {}): ChurnResult {
  const { commit, startedAt, clock, quiet, client, service } = aCellResult(aCell(load.world, 'allowed'))
  const latency = { p50Ms: 0.05, p99Ms: 0.4, meanMs: 0.08, count: 350 }
  return {
    load,
    commit,
    startedAt,
    clock,
    labBusyCores: 0.4,
    generatorCores: 0.2,
    clockReference: undefined,
    valid: true,
    writes: { p50Ms: 4, p99Ms: 12, p999Ms: 20, maxMs: 30, perSecond: 10, requests: 700, failedRequests: 0, dropped: 0 },
    checks: { allowed: client, denied: client },
    service,
    index: {
      apply: { member: latency, nest: latency, unnest: latency },
      lag: latency,
      lagsBelowZero: 0,
      entries: { memberships: 1, descendantPairs: 28, history: 40 },
      builtInMs: 12,
    },
    quiet,
    postgres: { cpuSecondsWholeRun: 9, memoryBytes: 2e8 },
    ...overrides,
  }
}

export function anOrgResult(cell: OrgCell, overrides: Partial<OrgResult> = {}): OrgResult {
  const { commit, startedAt, clock, quiet, client, service } = aCellResult(aCell('depth-1', 'allowed'))
  return {
    cell,
    commit,
    startedAt,
    clock,
    labBusyCores: 0.6,
    generatorCores: 0.5,
    clockReference: undefined,
    valid: true,
    allowedShare: 0.55,
    checks: client,
    writes: { p50Ms: 4, p99Ms: 12, p999Ms: 20, maxMs: 30, perSecond: 1, requests: 70, failedRequests: 0, timedOut: 0, dropped: 0, succeededWholeRun: 72 },
    fresh: undefined,
    service,
    spiceDb: undefined,
    caches: undefined,
    snapshots: undefined,
    quiet,
    postgres: { cpuSecondsWholeRun: 9, memoryBytes: 2e8 },
    ...overrides,
  }
}

export function aHotResult(cell: HotCell, overrides: Partial<HotResult> = {}): HotResult {
  const { commit, startedAt, clock, quiet, client, service } = aCellResult(aCell('depth-1', 'allowed'))
  return {
    cell,
    commit,
    startedAt,
    clock,
    labBusyCores: 0.8,
    generatorCores: 0.6,
    clockReference: undefined,
    valid: true,
    notValid: undefined,
    checks: client,
    warmUp: cell.target === 'document' ? { requests: 1000, drainMs: 300 } : { requests: 400, drainMs: 600 },
    bursts: cell.target === 'document' ? Array.from({ length: 5 }, () => ({ requests: 2000, drainMs: 900 })) : [],
    service,
    spiceDb: undefined,
    quiet,
    postgres: { cpuSecondsWholeRun: 12, memoryBytes: 2e8 },
    ...overrides,
  }
}

export interface Asked {
  name: string
  clock: number | undefined
  requests: RequestLog
}

export function aMeasurer(
  answer: (cell: Cell) => CellResult | undefined,
  written: (load: WriteLoad) => WriteResult | undefined = aWriteResult,
  churned: (load: ChurnLoad) => ChurnResult | undefined = (load) => aChurnResult(load),
  inOrg: (cell: OrgCell) => OrgResult | undefined = (cell) => anOrgResult(cell),
  hot: (cell: HotCell) => HotResult | undefined = (cell) => aHotResult(cell),
) {
  const asked: Asked[] = []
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
    write: (load, name, _dir, clock) => {
      asked.push({ name, clock, requests: 'dropped' })
      const counted = written(load)
      return Promise.resolve({
        record: {
          name,
          run: { write: load },
          contaminated: counted === undefined,
          clock: counted?.quiet.processorPerformanceMean,
          attempts: counted === undefined ? [] : [counted],
        },
        counted,
      })
    },
    churn: (load, name, _dir, clock) => {
      asked.push({ name, clock, requests: 'dropped' })
      const counted = churned(load)
      return Promise.resolve({
        record: {
          name,
          run: { churn: load },
          contaminated: counted === undefined,
          clock: counted?.quiet.processorPerformanceMean,
          attempts: counted === undefined ? [] : [counted],
        },
        counted,
      })
    },
    org: (cell, name, _dir, clock) => {
      asked.push({ name, clock, requests: 'dropped' })
      const counted = inOrg(cell)
      return Promise.resolve({
        record: {
          name,
          run: { org: cell },
          contaminated: counted === undefined,
          clock: counted?.quiet.processorPerformanceMean,
          attempts: counted === undefined ? [] : [counted],
        },
        counted,
      })
    },
    hot: (cell, name, _dir, clock) => {
      asked.push({ name, clock, requests: 'dropped' })
      const counted = hot(cell)
      return Promise.resolve({
        record: {
          name,
          run: { hot: cell },
          contaminated: counted === undefined,
          clock: counted?.quiet.processorPerformanceMean,
          attempts: counted === undefined ? [] : [counted],
        },
        counted,
      })
    },
  }
  return { measurer, asked }
}
