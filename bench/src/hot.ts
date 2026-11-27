import { setTimeout as sleep } from 'node:timers/promises'
import { alive } from '@keymaker/service/store/tuple-sql'
import { hotFolder, hotFolderDocuments, hotFolderWarmUpBatches, hotSubjects, type HotTarget, hotWarmUpChecks } from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServedRun, servedRunOf, type ServiceSummary, serviceOf } from './cell.ts'
import { type ClientResult, type HotCell, type HotClient, runHot } from './k6.ts'
import { adminUrl, type Lab, serviceToken, serviceUrl } from './lab.ts'
import { loadThroughWrite } from './load.ts'
import { orgServer } from './org.ts'
import type { Sampling } from './sampling.ts'
import type { Scripted } from './scripts.ts'
import { accounted, databaseOf, joinedReasons, measuredOn, notValidBecause, type Server } from './stage.ts'
import type { RunStats } from './stats.ts'
import { databaseUrl, onAdmin } from './templates.ts'

export interface HotResult extends ServedRun {
  cell: HotCell
  valid: boolean
  notValid: string | undefined
  checks: ClientResult
  service: ServiceSummary | undefined
  warmUp: HotClient['warmUp']
  bursts: HotClient['bursts']
}

const hotQuantumMs = 1000

export const hotServer = ({ dedup }: HotCell) => orgServer({ freshness: { quantumMs: hotQuantumMs }, dedup })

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
    `SELECT relation, subject_type, subject_id, subject_relation, count(*)::int AS tuples FROM tuples
      WHERE object_type = 'document' AND starts_with(object_id, 'hot_') AND ${alive}
      GROUP BY relation, subject_type, subject_id, subject_relation`,
  )
  const onlyTheFolder = [{ relation: 'folder', subject_type: 'folder', subject_id: hotFolder, subject_relation: '', tuples: hotFolderDocuments.length }]
  if (JSON.stringify(held) !== JSON.stringify(onlyTheFolder)) {
    throw new Error(
      `the hot documents must each hold one live folder tuple to folder:${hotFolder} and nothing else, so each answers as the folder does, and they hold ${JSON.stringify(held)}`,
    )
  }
  await sleep(2 * hotQuantumMs)
}

const warmUpChecksOf = (target: HotTarget) => (target === 'document' ? hotWarmUpChecks : hotFolderWarmUpBatches * hotFolderDocuments.length)

export function hotNotValidBecause({ warmUp, bursts, ...checks }: HotClient, target: HotTarget, statsReadFailed: boolean): string | undefined {
  const unfinished = bursts.filter(({ requests }) => requests < hotSubjects).length
  return joinedReasons([
    notValidBecause(checks, statsReadFailed),
    warmUp.requests < warmUpChecksOf(target) ? `the warm-up drained ${String(warmUp.requests)} of its ${String(warmUpChecksOf(target))} checks` : undefined,
    unfinished > 0 ? `${String(unfinished)} of ${String(bursts.length)} bursts didn't finish` : undefined,
  ])
}

export async function runHotCell(
  lab: Lab,
  sampling: Sampling,
  { run: { hot: cell }, k6 }: Scripted<{ hot: HotCell }>,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: HotResult; stats: RunStats | undefined }> {
  const server = hotServer(cell)
  const startedAt = new Date().toISOString()
  const served = await measuredOn(lab, sampling, server, rawDir, async () => {
    if (cell.target === 'folder') await placeHotDocuments(server)
    return accounted(lab, server, () => runHot(lab, k6, rawDir), cellClock)
  })
  const { client, stats } = served.measured
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} of the hot ${cell.target}'s checks unlike the oracle`)
  const { warmUp, bursts, ...checks } = client
  const notValid = hotNotValidBecause(client, cell.target, stats === undefined)
  return {
    result: {
      ...servedRunOf(lab.commit, startedAt, served),
      cell,
      valid: notValid === undefined,
      notValid,
      checks,
      service: serviceOf(served.measured),
      warmUp,
      bursts,
    },
    stats,
  }
}

export function hotUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: Scripted<{ hot: HotCell }>,
  rawDir: string,
  cellClock?: number,
): Promise<Outcome<{ result: HotResult; stats: RunStats | undefined }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runHotCell(lab, sampling, cell, attemptDir, cellClock))
}
