import { setTimeout as sleep } from 'node:timers/promises'
import type { ClockOffset } from './clock.ts'
import { type Outcome, rerunInAttempts } from './cell.ts'
import { type ClientResult, type Latencies, runWrites, type WriteEdges, type WriteLoad } from './k6.ts'
import { adminUrl, type Lab } from './lab.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { databaseOf, measuredOn, notValidBecause, type Server } from './stage.ts'
import { type Latency, latencyOf, statsSince } from './stats.ts'
import { onAdmin } from './templates.ts'
import { smallWorld } from './worlds.ts'

export interface WalCounters {
  bytes: number
  flushes: number
}

export type WriteService = { scheme: 'a'; cpuSeconds: number; poolWait: Latency } | { scheme: 'b'; cpuSeconds: number }

export interface WriteResult {
  cell: WriteLoad
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  valid: boolean
  writes: Latencies & { perSecond: number; requests: number; failedRequests: number }
  reads: ClientResult | undefined
  wal: WalCounters & { flushesPerWrite: number | undefined }
  service: WriteService | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number }
}

export const writeWorld = 'depth-8'
export const writePoolSize = 64
const auxiliaryReportMs = 1500
const backendsGoneMs = 5000

export async function walCounters(url: string): Promise<WalCounters> {
  const [row] = await onAdmin<{ bytes: string; flushes: string }>(
    url,
    "SELECT (SELECT wal_bytes FROM pg_stat_wal)::text AS bytes, (SELECT coalesce(sum(fsyncs), 0) FROM pg_stat_io WHERE object = 'wal')::text AS flushes",
  )
  if (row === undefined) throw new Error('Postgres returned no WAL counters')
  return { bytes: Number(row.bytes), flushes: Number(row.flushes) }
}

async function walAfterTheServer(database: string): Promise<WalCounters> {
  const pids = (await onAdmin<{ pid: number }>(adminUrl, 'SELECT pid FROM pg_stat_activity WHERE datname = $1', [database])).map(({ pid }) => pid)
  await onAdmin(adminUrl, 'SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [pids])
  const deadline = Date.now() + backendsGoneMs
  while ((await onAdmin(adminUrl, 'SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1::int[])', [pids])).length > 0) {
    if (Date.now() > deadline) throw new Error(`the server's backends were still running ${String(backendsGoneMs)} ms after they were told to end`)
    await sleep(50)
  }
  await sleep(auxiliaryReportMs)
  return walCounters(adminUrl)
}

export function serviceDuring(edges: WriteEdges): WriteService | undefined {
  if (edges.scheme === 'b') {
    const { before, after } = edges
    return before.cpuMicros === undefined || after.cpuMicros === undefined ? undefined : { scheme: 'b', cpuSeconds: (after.cpuMicros - before.cpuMicros) / 1e6 }
  }
  const { before, after } = edges
  if (before.stats === undefined || after.stats === undefined) return undefined
  const during = statsSince(before.stats, after.stats)
  return { scheme: 'a', cpuSeconds: during.cpuMicros / 1e6, poolWait: latencyOf(during.database.poolWait) }
}

export async function runWriteCell(lab: Lab, sampling: Sampling, cell: WriteLoad, rawDir: string, cellClock?: number): Promise<{ result: WriteResult }> {
  const question = { ...smallWorld(writeWorld).asked.allowed, allowed: true }
  const server: Exclude<Server, 'bare'> =
    cell.scheme === 'a'
      ? { service: { world: writeWorld, switches: { checkCaches: true, groupMode: 'index' }, poolSize: writePoolSize } }
      : { bprototype: { world: writeWorld, poolSize: writePoolSize } }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, async () => {
    const [postgresBefore, generatorBefore, walBefore] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6'), walCounters(adminUrl)])
    const run = await runWrites(lab, cell, question, rawDir)
    const [postgresAfter, generatorAfter] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6')])
    const walAfter = await walAfterTheServer(databaseOf(server))
    const runMs = run.endedAt - run.startedAt
    const service = serviceDuring(run)
    const postgresCpuUsec = postgresAfter.cpuUsec - postgresBefore.cpuUsec
    const busyCores = service === undefined ? undefined : labBusyCores(service.cpuSeconds * 1e6, run.after.at - run.before.at, postgresCpuUsec, runMs)
    const reference = busyCores === undefined ? undefined : clockReference(cellClock, busyCores)
    const wal = { bytes: walAfter.bytes - walBefore.bytes, flushes: walAfter.flushes - walBefore.flushes }
    const generatorCores = (generatorAfter.cpuUsec - generatorBefore.cpuUsec) / 1000 / runMs
    return { measured: { ...run, service, postgresCpuUsec, busyCores, reference, wal, generatorCores }, clockReference: reference }
  })
  const { writes, reads } = measured.client
  if (reads !== undefined && reads.wrongAnswers > 0)
    throw new Error(`the service answered ${String(reads.wrongAnswers)} checks of ${writeWorld} wrong while writes ran`)
  const { service } = measured
  return {
    result: {
      cell,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: measured.busyCores,
      generatorCores: measured.generatorCores,
      clockReference: measured.reference,
      valid:
        writes.failedRequests === 0 &&
        (cell.readsRate === undefined || (reads !== undefined && notValidBecause(reads, false) === undefined)) &&
        service !== undefined,
      writes: { ...writes, perSecond: writes.requests / cell.seconds },
      reads,
      wal: { ...measured.wal, flushesPerWrite: writes.succeededWholeRun > 0 ? measured.wal.flushes / writes.succeededWholeRun : undefined },
      service,
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6 },
    },
  }
}

export function writesUntilQuiet(lab: Lab, sampling: Sampling, cell: WriteLoad, rawDir: string, cellClock?: number): Promise<Outcome<{ result: WriteResult }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runWriteCell(lab, sampling, cell, attemptDir, cellClock))
}
