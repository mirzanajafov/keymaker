import { setTimeout as sleep } from 'node:timers/promises'
import { hotFolder, hotFolderDocuments, hotSubjects } from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, type HotCell, type HotClient, runHot } from './k6.ts'
import { adminUrl, type Lab, serviceToken, serviceUrl } from './lab.ts'
import { loadThroughWrite } from './load.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { accounted, databaseOf, joinedReasons, measuredOn, notValidBecause, type Server } from './stage.ts'
import type { RunStats } from './stats.ts'
import { databaseUrl, onAdmin } from './templates.ts'
import { orgWorldName } from './worlds.ts'

export interface HotResult {
  cell: HotCell
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  valid: boolean
  checks: ClientResult
  bursts: HotClient['bursts']
  service: ServiceSummary | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number; memoryBytes: number }
}

const hotQuantumMs = 1000

function hotServer({ dedup }: HotCell): Exclude<Server, 'bare'> {
  return { service: { world: orgWorldName, switches: { checkCaches: true, groupMode: 'index', checkDedup: dedup, quantumMs: hotQuantumMs } } }
}

async function placeHotDocuments(server: Exclude<Server, 'bare'>): Promise<void> {
  const inFolder = hotFolderDocuments.map((document) => ({
    objectType: 'document',
    objectId: document,
    relation: 'folder',
    subjectType: 'folder',
    subjectId: hotFolder,
    subjectRelation: '',
  }))
  await loadThroughWrite(serviceUrl, serviceToken, inFolder)
  const held = await onAdmin(
    databaseUrl(adminUrl, databaseOf(server)),
    "SELECT relation, count(*)::int AS tuples FROM tuples WHERE object_type = 'document' AND starts_with(object_id, 'hot_') GROUP BY relation",
  )
  const onlyTheFolder = [{ relation: 'folder', tuples: hotFolderDocuments.length }]
  if (JSON.stringify(held) !== JSON.stringify(onlyTheFolder)) {
    throw new Error(
      `the hot documents must reach folder:${hotFolder} and nothing else, so each answers as the folder does, and they hold ${JSON.stringify(held)}`,
    )
  }
  await sleep(2 * hotQuantumMs)
}

export async function runHotCell(
  lab: Lab,
  sampling: Sampling,
  cell: HotCell,
  readsDir: string,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: HotResult; stats: RunStats | undefined }> {
  const server = hotServer(cell)
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, async () => {
    if (cell.target === 'folder') await placeHotDocuments(server)
    return accounted(lab, server, () => runHot(lab, cell, readsDir, rawDir), cellClock)
  })
  const { client, stats } = measured
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} of the hot ${cell.target}'s checks unlike the oracle`)
  const { bursts, ...checks } = client
  const unfinished = bursts.filter(({ requests }) => requests < hotSubjects).length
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
        joinedReasons([notValidBecause(checks, stats === undefined), unfinished > 0 ? `${String(unfinished)} bursts didn't finish` : undefined]) === undefined,
      checks,
      bursts,
      service: stats === undefined ? undefined : summaryOf(stats, measured.serverMemoryBytes),
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6, memoryBytes: measured.postgresMemoryBytes },
    },
    stats,
  }
}

export function hotUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: HotCell,
  readsDir: string,
  rawDir: string,
  cellClock?: number,
): Promise<Outcome<{ result: HotResult; stats: RunStats | undefined }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runHotCell(lab, sampling, cell, readsDir, attemptDir, cellClock))
}
