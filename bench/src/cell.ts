import { mkdir } from 'node:fs/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, type RequestLog, runChecks } from './k6.ts'
import { adminUrl, type Lab, type Switches } from './lab.ts'
import { rawPath } from './paths.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { measuredOn, notValidBecause } from './stage.ts'
import { type Latency, latencyOf, statsSince } from './stats.ts'
import { onAdmin } from './templates.ts'
import { smallWorld } from './worlds.ts'

export interface Cell {
  world: string
  subject: 'allowed' | 'denied'
  rate: number
  seconds: number
  switches: Switches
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

export interface CellResult {
  cell: Cell
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  valid: boolean
  client: ClientResult
  service: ServiceSummary | undefined
  quiet: QuietRun
  postgres: {
    cpuSecondsWholeRun: number
    memoryBytes: number
    settings: Record<string, string>
  }
}

const noiseRetries = 3

export async function runCell(
  lab: Lab,
  sampling: Sampling,
  cell: Cell,
  rawDir: string,
  requests: RequestLog,
  cellClock?: number,
): Promise<{ result: CellResult; stats: ServiceStats | undefined }> {
  const question = { ...smallWorld(cell.world).asked[cell.subject], allowed: cell.subject === 'allowed' }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, { service: { world: cell.world, switches: cell.switches } }, async () => {
    const [postgresBefore, generatorBefore] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6')])
    const checks = await runChecks(lab, question, cell.rate, cell.seconds, rawDir, requests)
    const [postgresAfter, keymaker, generatorAfter] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('keymaker'), lab.cgroupOf('k6')])
    const { before, after } = checks
    const runMs = checks.endedAt - checks.startedAt
    const stats = before.stats === undefined || after.stats === undefined ? undefined : statsSince(before.stats, after.stats)
    const busyCores =
      stats === undefined ? undefined : labBusyCores(stats.cpuMicros, after.at - before.at, postgresAfter.cpuUsec - postgresBefore.cpuUsec, runMs)
    const generatorCores = (generatorAfter.cpuUsec - generatorBefore.cpuUsec) / 1000 / runMs
    const settings = await onAdmin<{ name: string; setting: string }>(
      adminUrl,
      "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
    )
    const reference = busyCores === undefined ? undefined : clockReference(cellClock, busyCores)
    return {
      measured: { ...checks, stats, postgresBefore, postgresAfter, keymaker, settings, busyCores, generatorCores, reference },
      clockReference: reference,
    }
  })
  const { client } = measured
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} checks of ${cell.world} wrong`)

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
      valid: notValidBecause(client, stats === undefined) === undefined,
      client,
      service: stats === undefined ? undefined : summaryOf(stats, measured.keymaker.memoryBytes),
      quiet,
      postgres: {
        cpuSecondsWholeRun: (measured.postgresAfter.cpuUsec - measured.postgresBefore.cpuUsec) / 1e6,
        memoryBytes: measured.postgresAfter.memoryBytes,
        settings: Object.fromEntries(measured.settings.map(({ name, setting }) => [name, setting])),
      },
    },
    stats,
  }
}

export function summaryOf(stats: ServiceStats, memoryBytes: number): ServiceSummary {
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
  cell: Cell,
  rawDir: string,
  requests: RequestLog,
  cellClock?: number,
): Promise<Outcome<{ result: CellResult; stats: ServiceStats | undefined }>> {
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
