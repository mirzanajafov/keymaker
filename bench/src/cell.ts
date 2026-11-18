import { mkdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type ClientResult, runChecks } from './k6.ts'
import { adminUrl, type Lab, type Switches, withCleanup } from './lab.ts'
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

const runDatabase = 'keymaker_run'
const settleMs = 10_000
const noiseRetries = 3

export async function runCell(
  lab: Lab,
  sampling: Sampling,
  cell: Cell,
  rawDir: string,
  referenceProcessorPerformance?: number,
): Promise<{ result: CellResult; stats: ServiceStats }> {
  const question = { ...smallWorld(cell.world).asked[cell.subject], allowed: cell.subject === 'allowed' }
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
  await cloneWorld(adminUrl, templateName(cell.world), runDatabase)
  const startedAt = new Date().toISOString()
  const { run, quiet, postgresBefore, postgresAfter, keymaker, settings } = await withCleanup(
    async () => {
      await lab.serve(runDatabase, cell.switches)
      await sleep(settleMs)
      refuseLowMemory(sampling)
      const before = await lab.cgroupOf('postgres')
      const checks = await runChecks(lab, question, cell.rate, cell.seconds, rawDir)
      const [after, service, runQuiet] = await Promise.all([
        lab.cgroupOf('postgres'),
        lab.cgroupOf('keymaker'),
        quietOfRun(sampling, { startedAt: checks.before.at, endedAt: checks.after.at }, referenceProcessorPerformance),
      ])
      const settingRows = await onAdmin<{ name: string; setting: string }>(
        adminUrl,
        "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
      )
      return { run: checks, quiet: runQuiet, postgresBefore: before, postgresAfter: after, keymaker: service, settings: settingRows }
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

export async function runUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: Cell,
  rawDir: string,
  referenceProcessorPerformance?: number,
): Promise<{ attempts: CellResult[]; stats: ServiceStats }> {
  const attempts: CellResult[] = []
  for (let attempt = 1; ; attempt += 1) {
    const attemptDir = `${rawDir}/attempt-${String(attempt)}`
    await mkdir(fileURLToPath(new URL(`../raw/${attemptDir}/`, import.meta.url)), { recursive: true })
    const { result, stats } = await runCell(lab, sampling, cell, attemptDir, referenceProcessorPerformance)
    attempts.push(result)
    if (result.quiet.noise.length === 0 || attempt > noiseRetries) return { attempts, stats }
    console.info(`attempt ${String(attempt)} was noisy, running it again: ${result.quiet.noise.join(', ')}`)
  }
}
