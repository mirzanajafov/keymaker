import { mkdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, measuredWindow, runChecks } from './k6.ts'
import { adminUrl, type Lab, type Switches, withCleanup } from './lab.ts'
import { rawPath } from './paths.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import { type QuietRun, quietOfRun, refuseLowMemory, type Sampling } from './sampling.ts'
import { type Latency, latencyOf, statsSince } from './stats.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'
import { smallWorld } from './worlds.ts'

export interface Cell {
  world: string
  subject: 'allowed' | 'denied'
  rate: number
  seconds: number
  switches: Switches
}

export interface CellResult {
  cell: Cell
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number
  clockReference: number | undefined
  valid: boolean
  client: ClientResult
  service: {
    checks: number
    evaluation: Latency
    queriesPerCheck: number
    poolWait: Latency
    eventLoopDelay: Latency
    cache: Record<string, number>
    cpuSeconds: number
    memoryBytes: number
  }
  quiet: QuietRun
  postgres: {
    cpuSecondsWholeRun: number
    memoryBytes: number
    settings: Record<string, string>
  }
}

export const runDatabase = 'keymaker_run'
export const settleMs = 10_000
const noiseRetries = 3

export async function runCell(
  lab: Lab,
  sampling: Sampling,
  cell: Cell,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: CellResult; stats: ServiceStats }> {
  const question = { ...smallWorld(cell.world).asked[cell.subject], allowed: cell.subject === 'allowed' }
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
  await cloneWorld(adminUrl, templateName(cell.world), runDatabase)
  const startedAt = new Date().toISOString()
  const { run, clock, busyCores, reference, quiet, postgresBefore, postgresAfter, keymaker, settings } = await withCleanup(
    async () => {
      await lab.serve(runDatabase, cell.switches)
      await sleep(settleMs)
      refuseLowMemory(sampling)
      const offset = await lab.clockOffset('keymaker')
      const before = await lab.cgroupOf('postgres')
      const checks = await runChecks(lab, question, cell.rate, cell.seconds, rawDir)
      const [after, service] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('keymaker')])
      const window = measuredWindow(checks, offset)
      const cores = labBusyCores(
        checks.after.stats.cpuMicros - checks.before.stats.cpuMicros,
        window.endedAt - window.startedAt,
        after.cpuUsec - before.cpuUsec,
        checks.endedAt - checks.startedAt,
      )
      const judgedAgainst = clockReference(cellClock, cores)
      const runQuiet = await quietOfRun(sampling, window, judgedAgainst)
      const settingRows = await onAdmin<{ name: string; setting: string }>(
        adminUrl,
        "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
      )
      return {
        run: checks,
        clock: offset,
        busyCores: cores,
        reference: judgedAgainst,
        quiet: runQuiet,
        postgresBefore: before,
        postgresAfter: after,
        keymaker: service,
        settings: settingRows,
      }
    },
    async () => {
      await lab.stopService()
      await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
    },
  )
  const { client } = run
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} checks of ${cell.world} wrong`)

  const stats = statsSince(run.before.stats, run.after.stats)
  const checks = stats.checks.evaluation.count
  return {
    result: {
      cell,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: busyCores,
      clockReference: reference,
      valid: client.dropped === 0 && client.failedRequests === 0,
      client,
      service: {
        checks,
        evaluation: latencyOf(stats.checks.evaluation),
        queriesPerCheck: stats.database.checkQueries / checks,
        poolWait: latencyOf(stats.database.poolWait),
        eventLoopDelay: latencyOf(stats.eventLoopDelay),
        cache: stats.checks.cache,
        cpuSeconds: stats.cpuMicros / 1e6,
        memoryBytes: keymaker.memoryBytes,
      },
      quiet,
      postgres: {
        cpuSecondsWholeRun: (postgresAfter.cpuUsec - postgresBefore.cpuUsec) / 1e6,
        memoryBytes: postgresAfter.memoryBytes,
        settings: Object.fromEntries(settings.map(({ name, setting }) => [name, setting])),
      },
    },
    stats,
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
  cellClock?: number,
): Promise<Outcome<{ result: CellResult; stats: ServiceStats }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runCell(lab, sampling, cell, attemptDir, cellClock))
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
