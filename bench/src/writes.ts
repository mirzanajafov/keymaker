import type { ClockOffset } from './clock.ts'
import { type Outcome, rerunInAttempts } from './cell.ts'
import { type ClientResult, type Latencies, runWrites, type WriteLoad } from './k6.ts'
import { adminUrl, type Lab } from './lab.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { measuredOn, notValidBecause } from './stage.ts'
import { statsSince } from './stats.ts'
import { onAdmin } from './templates.ts'
import { smallWorld } from './worlds.ts'

export interface WalCounters {
  bytes: number
  flushes: number
}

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
  wal: WalCounters & { flushesPerWrite: number }
  service: { cpuSeconds: number } | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number }
}

const writeWorld = 'depth-8'

export async function walCounters(url: string): Promise<WalCounters> {
  const [row] = await onAdmin<{ bytes: string; flushes: string }>(
    url,
    "SELECT (SELECT wal_bytes FROM pg_stat_wal)::text AS bytes, (SELECT coalesce(sum(fsyncs), 0) FROM pg_stat_io WHERE object = 'wal')::text AS flushes",
  )
  if (row === undefined) throw new Error('Postgres returned no WAL counters')
  return { bytes: Number(row.bytes), flushes: Number(row.flushes) }
}

export async function runWriteCell(lab: Lab, sampling: Sampling, cell: WriteLoad, rawDir: string, cellClock?: number): Promise<{ result: WriteResult }> {
  const question = { ...smallWorld(writeWorld).asked.allowed, allowed: true }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(
    lab,
    sampling,
    { service: { world: writeWorld, switches: { checkCaches: true, groupMode: 'index' } } },
    async () => {
      const [postgresBefore, generatorBefore, walBefore] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6'), walCounters(adminUrl)])
      const run = await runWrites(lab, cell, question, rawDir)
      const [postgresAfter, generatorAfter, walAfter] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6'), walCounters(adminUrl)])
      const { before, after } = run
      const runMs = run.endedAt - run.startedAt
      const stats = before.stats === undefined || after.stats === undefined ? undefined : statsSince(before.stats, after.stats)
      const postgresCpuUsec = postgresAfter.cpuUsec - postgresBefore.cpuUsec
      const busyCores = stats === undefined ? undefined : labBusyCores(stats.cpuMicros, after.at - before.at, postgresCpuUsec, runMs)
      const reference = busyCores === undefined ? undefined : clockReference(cellClock, busyCores)
      const wal = { bytes: walAfter.bytes - walBefore.bytes, flushes: walAfter.flushes - walBefore.flushes }
      const generatorCores = (generatorAfter.cpuUsec - generatorBefore.cpuUsec) / 1000 / runMs
      return { measured: { ...run, stats, postgresCpuUsec, busyCores, reference, wal, generatorCores }, clockReference: reference }
    },
  )
  const { writes, reads } = measured.client
  if (reads !== undefined && reads.wrongAnswers > 0)
    throw new Error(`the service answered ${String(reads.wrongAnswers)} checks of ${writeWorld} wrong while writes ran`)
  const { stats } = measured
  return {
    result: {
      cell,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: measured.busyCores,
      generatorCores: measured.generatorCores,
      clockReference: measured.reference,
      valid: writes.failedRequests === 0 && (reads === undefined || notValidBecause(reads, false) === undefined) && stats !== undefined,
      writes: { ...writes, perSecond: writes.requests / cell.seconds },
      reads,
      wal: { ...measured.wal, flushesPerWrite: measured.wal.flushes / writes.wholeRun },
      service: stats === undefined ? undefined : { cpuSeconds: stats.cpuMicros / 1e6 },
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6 },
    },
  }
}

export function writesUntilQuiet(lab: Lab, sampling: Sampling, cell: WriteLoad, rawDir: string, cellClock?: number): Promise<Outcome<{ result: WriteResult }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runWriteCell(lab, sampling, cell, attemptDir, cellClock))
}
