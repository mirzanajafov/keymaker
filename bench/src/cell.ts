import { setTimeout as sleep } from 'node:timers/promises'
import type { ServiceStats } from '@keymaker/service/api/stats.controller'
import { type ClientResult, runChecks } from './k6.ts'
import { adminUrl, type CgroupReading, type Lab, type LabService, type Switches } from './lab.ts'
import { type Latency, latencyOf, readStats, statsSince } from './stats.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'
import { smallWorld } from './worlds.ts'

export interface Cell {
  world: string
  subject: 'allowed' | 'denied'
  rate: number
  seconds: number
  switches: Switches
}

export interface Usage {
  cpuSeconds: number
  memoryBytes: number
  memoryPeakBytes: number
}

export interface CellResult {
  cell: Cell
  commit: string
  startedAt: string
  counts: boolean
  client: ClientResult
  service: {
    checks: number
    evaluation: Latency
    queriesPerCheck: number
    poolWait: Latency
    eventLoopDelay: Latency
    cache: Record<string, number>
  }
  usage: Record<LabService, Usage>
  postgresSettings: Record<string, string>
}

const runDatabase = 'keymaker_run'
const settleMs = 10_000
const warmUpSeconds = 2

function usageBetween(before: CgroupReading, after: CgroupReading): Usage {
  return { cpuSeconds: (after.cpuUsec - before.cpuUsec) / 1e6, memoryBytes: after.memoryBytes, memoryPeakBytes: after.memoryPeakBytes }
}

async function readings(lab: Lab): Promise<[ServiceStats, CgroupReading, CgroupReading]> {
  return Promise.all([readStats(), lab.cgroupOf('keymaker'), lab.cgroupOf('postgres')])
}

export async function runCell(lab: Lab, cell: Cell, rawDir: string): Promise<{ result: CellResult; stats: ServiceStats }> {
  const { name, asked } = smallWorld(cell.world)
  const question = { resource: asked.resource, permission: asked.permission, subject: asked[cell.subject], allowed: cell.subject === 'allowed' }
  await lab.stopService()
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
  await cloneWorld(adminUrl, templateName(name), runDatabase)
  await lab.serve(runDatabase, cell.switches)
  await sleep(settleMs)
  await runChecks(lab, question, cell.rate, warmUpSeconds)

  const startedAt = new Date().toISOString()
  const [statsBefore, keymakerBefore, postgresBefore] = await readings(lab)
  const client = await runChecks(lab, question, cell.rate, cell.seconds, `${rawDir}/requests.json.gz`)
  const [statsAfter, keymakerAfter, postgresAfter] = await readings(lab)
  const settings = await onAdmin<{ name: string; setting: string }>(
    adminUrl,
    "SELECT name, setting FROM pg_settings WHERE source NOT IN ('default', 'override') ORDER BY name",
  )
  await lab.stopService()
  await onAdmin(adminUrl, `DROP DATABASE ${runDatabase}`)
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} checks of ${name} wrong`)

  const stats = statsSince(statsBefore, statsAfter)
  const checks = stats.checks.evaluation.count
  return {
    result: {
      cell,
      commit: lab.commit,
      startedAt,
      counts: client.dropped === 0 && client.failedRequests === 0,
      client,
      service: {
        checks,
        evaluation: latencyOf(stats.checks.evaluation),
        queriesPerCheck: stats.database.queries / checks,
        poolWait: latencyOf(stats.database.poolWait),
        eventLoopDelay: latencyOf(stats.eventLoopDelay),
        cache: stats.checks.cache,
      },
      usage: { keymaker: usageBetween(keymakerBefore, keymakerAfter), postgres: usageBetween(postgresBefore, postgresAfter) },
      postgresSettings: Object.fromEntries(settings.map(({ name: setting, setting: value }) => [setting, value])),
    },
    stats,
  }
}
