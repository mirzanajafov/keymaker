import { mkdir } from 'node:fs/promises'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, type RequestLog, runChecks } from './k6.ts'
import { adminUrl, type Lab, spiceDbEnvironment, type Switches } from './lab.ts'
import type { Scripted } from './scripts.ts'
import { rawPath } from './paths.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { type SpiceDbArm, spiceDbSettingsOf } from './spicedb-arms.ts'
import type { SpiceDbStats } from './spicedb-metrics.ts'
import { type Accounting, accounted, generatorNotValidBecause, joinedReasons, measuredOn, notValidBecause, servedBy, type Server } from './stage.ts'
import { type Latency, latencyOf, type RunStats } from './stats.ts'
import { onAdmin } from './templates.ts'

export interface Cell {
  world: string
  subject: 'allowed' | 'denied'
  rate: number
  seconds: number
  switches: Switches
  spiceDb?: SpiceDbArm
}

export interface ServiceSummary {
  checks: number
  evaluation: Latency
  queriesPerCheck: number
  poolWait: Latency
  eventLoopDelay: Latency
  cache: Record<string, number>
  cpuSeconds: number
  memoryBytes: number
}

export interface ServedRun {
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number; memoryBytes: number }
}

export interface Served {
  measured: Accounting
  clock: ClockOffset
  quiet: QuietRun
}

export type SpiceDbSummary = SpiceDbStats & { memoryBytes: number; environment: Record<string, string> }

export function servedRunOf(commit: string, startedAt: string, { measured, clock, quiet }: Served): ServedRun {
  return {
    commit,
    startedAt,
    clock,
    labBusyCores: measured.busyCores,
    generatorCores: measured.generatorCores,
    clockReference: measured.reference,
    quiet,
    postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6, memoryBytes: measured.postgresMemoryBytes },
  }
}

export function serviceOf({ stats, serverMemoryBytes }: { stats: RunStats | undefined; serverMemoryBytes: number }): ServiceSummary | undefined {
  return stats === undefined ? undefined : summaryOf(stats, serverMemoryBytes)
}

interface ServerReadings {
  stats: RunStats | undefined
  spiceDb: SpiceDbStats | undefined
  serverMemoryBytes: number
}

function spiceDbOf(server: Exclude<Server, 'bare'>, { spiceDb, serverMemoryBytes }: ServerReadings): SpiceDbSummary | undefined {
  if (spiceDb === undefined || !('spicedb' in server)) return undefined
  return { ...spiceDb, memoryBytes: serverMemoryBytes, environment: spiceDbEnvironment(server.spicedb.settings) }
}

interface ServerSummaries {
  service: ServiceSummary | undefined
  spiceDb: SpiceDbSummary | undefined
}

export function serverSummariesOf(server: Exclude<Server, 'bare'>, measured: ServerReadings): ServerSummaries {
  return { service: serviceOf(measured), spiceDb: spiceDbOf(server, measured) }
}

export const serverStatsMissing = ({ service, spiceDb }: ServerSummaries) => service === undefined && spiceDb === undefined

export function cellServer({ world, switches, spiceDb }: Cell): Exclude<Server, 'bare'> {
  if (spiceDb === undefined) return { service: { world, switches } }
  if (switches.groupMode !== 'walk')
    throw new Error(`SpiceDB walks its groups, so a SpiceDB cell's group mode is walk, and this one on ${world} asks for ${switches.groupMode}`)
  return { spicedb: { world, settings: spiceDbSettingsOf(spiceDb, switches.quantumMs, switches.checkCaches) } }
}

export interface CellResult extends ServedRun {
  cell: Cell
  valid: boolean
  client: ClientResult
  service: ServiceSummary | undefined
  spiceDb: SpiceDbSummary | undefined
  postgres: ServedRun['postgres'] & { settings: Record<string, string> }
}

const noiseRetries = 3

export async function runCell(
  lab: Lab,
  sampling: Sampling,
  { run: { check: cell }, k6 }: Scripted<{ check: Cell }>,
  rawDir: string,
  requests: RequestLog,
  cellClock?: number,
): Promise<{ result: CellResult; stats: RunStats | undefined }> {
  const server = cellServer(cell)
  const startedAt = new Date().toISOString()
  const served = await measuredOn(lab, sampling, server, rawDir, async () => {
    const counted = await accounted(lab, server, () => runChecks(lab, servedBy(server), k6, rawDir, requests), cellClock)
    const settings = await onAdmin<{ name: string; setting: string }>(
      adminUrl,
      "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
    )
    return { measured: { ...counted.measured, settings }, clockReference: counted.clockReference }
  })
  const { measured } = served
  const { client } = measured
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} checks of ${cell.world} wrong`)

  const base = servedRunOf(lab.commit, startedAt, served)
  const summaries = serverSummariesOf(server, measured)
  return {
    result: {
      ...base,
      cell,
      valid: joinedReasons([notValidBecause(client, serverStatsMissing(summaries)), generatorNotValidBecause(served.quiet)]) === undefined,
      client,
      ...summaries,
      postgres: { ...base.postgres, settings: Object.fromEntries(measured.settings.map(({ name, setting }) => [name, setting])) },
    },
    stats: measured.stats,
  }
}

export function summaryOf(stats: RunStats, memoryBytes: number): ServiceSummary {
  const checks = stats.checks.evaluation.count
  return {
    checks,
    evaluation: latencyOf(stats.checks.evaluation),
    queriesPerCheck: stats.database.checkQueries / checks,
    poolWait: latencyOf(stats.database.poolWait),
    eventLoopDelay: latencyOf(stats.eventLoopDelay),
    cache: stats.checks.cache,
    cpuSeconds: stats.cpuMicros / 1e6,
    memoryBytes,
  }
}

export type Outcome<T> = { quiet: true; attempts: T[]; counted: T } | { quiet: false; attempts: T[] }

export async function rerunWhileNoisy<T extends { result: { quiet: { noise: readonly string[] } } }>(
  attempt: (number: number) => Promise<T>,
): Promise<Outcome<T>> {
  const attempts: T[] = []
  for (let number = 1; number <= 1 + noiseRetries; number += 1) {
    const tried = await attempt(number)
    attempts.push(tried)
    if (tried.result.quiet.noise.length === 0) return { quiet: true, attempts, counted: tried }
    console.info(`attempt ${String(number)} was noisy: ${tried.result.quiet.noise.join(', ')}`)
  }
  return { quiet: false, attempts }
}

export function runUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: Scripted<{ check: Cell }>,
  rawDir: string,
  requests: RequestLog,
  cellClock?: number,
): Promise<Outcome<{ result: CellResult; stats: RunStats | undefined }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runCell(lab, sampling, cell, attemptDir, requests, cellClock))
}

export function rerunInAttempts<T extends { result: { quiet: { noise: readonly string[] } } }>(
  rawDir: string,
  attempt: (attemptDir: string) => Promise<T>,
): Promise<Outcome<T>> {
  return rerunWhileNoisy(async (number) => {
    const attemptDir = `${rawDir}/attempt-${String(number)}`
    await mkdir(rawPath(attemptDir), { recursive: true })
    return attempt(attemptDir)
  })
}
