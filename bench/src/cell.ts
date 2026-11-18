import { setTimeout as sleep } from 'node:timers/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type ClientResult, runChecks } from './k6.ts'
import { adminUrl, type Lab, type Switches, withCleanup } from './lab.ts'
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
  postgres: {
    cpuSecondsWholeRun: number
    memoryBytes: number
    settings: Record<string, string>
  }
}

const runDatabase = 'keymaker_run'
const settleMs = 10_000

export async function runCell(lab: Lab, cell: Cell, rawDir: string): Promise<{ result: CellResult; stats: ServiceStats }> {
  const question = { ...smallWorld(cell.world).asked[cell.subject], allowed: cell.subject === 'allowed' }
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
  await cloneWorld(adminUrl, templateName(cell.world), runDatabase)
  const startedAt = new Date().toISOString()
  const { run, postgresBefore, postgresAfter, keymaker, settings } = await withCleanup(
    async () => {
      await lab.serve(runDatabase, cell.switches)
      await sleep(settleMs)
      const before = await lab.cgroupOf('postgres')
      const checks = await runChecks(lab, question, cell.rate, cell.seconds, rawDir)
      const [after, service] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('keymaker')])
      const settingRows = await onAdmin<{ name: string; setting: string }>(
        adminUrl,
        "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
      )
      return { run: checks, postgresBefore: before, postgresAfter: after, keymaker: service, settings: settingRows }
    },
    async () => {
      await lab.stopService()
      await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
    },
  )
  const { client } = run
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} checks of ${cell.world} wrong`)

  const stats = statsSince(run.before, run.after)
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
      postgres: {
        cpuSecondsWholeRun: (postgresAfter.cpuUsec - postgresBefore.cpuUsec) / 1e6,
        memoryBytes: postgresAfter.memoryBytes,
        settings: Object.fromEntries(settings.map(({ name, setting }) => [name, setting])),
      },
    },
    stats,
  }
}
