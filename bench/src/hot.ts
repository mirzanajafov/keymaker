import { setTimeout as sleep } from 'node:timers/promises'
import { alive } from '@keymaker/service/store/tuple-sql'
import type { Tuple } from '@keymaker/service/store/tuples'
import { hotFolder, hotFolderDocuments, hotFolderWarmUpBatches, hotSubjects, type HotTarget, hotWarmUpChecks } from '../k6/keys.ts'
import {
  type Outcome,
  rerunInAttempts,
  type ServedRun,
  servedRunOf,
  serverStatsMissing,
  serverSummariesOf,
  type ServiceSummary,
  type SpiceDbSummary,
} from './cell.ts'
import { type ClientResult, type HotCell, type HotClient, runHot } from './k6.ts'
import { adminUrl, type Lab, serviceToken, serviceUrl } from './lab.ts'
import { loadThroughWrite } from './load.ts'
import { orgServer } from './org.ts'
import type { Sampling } from './sampling.ts'
import type { Scripted } from './scripts.ts'
import { documentsHeld, spiceDbClient, touchInSpiceDb } from './spicedb.ts'
import { accounted, databaseOf, generatorNotValidBecause, joinedReasons, measuredOn, notValidBecause, servedBy, type Server } from './stage.ts'
import type { RunStats } from './stats.ts'
import { databaseUrl, onAdmin } from './templates.ts'

export interface HotResult extends ServedRun {
  cell: HotCell
  valid: boolean
  notValid: string | undefined
  checks: ClientResult
  service: ServiceSummary | undefined
  spiceDb: SpiceDbSummary | undefined
  warmUp: HotClient['warmUp']
  bursts: HotClient['bursts']
}

const hotQuantumMs = 1000

export const hotServer = ({ dedup, spiceDb }: HotCell) => orgServer({ quantumMs: hotQuantumMs }, dedup, spiceDb)

const inFolder: Tuple[] = hotFolderDocuments.map((document) => ({
  objectType: 'document',
  objectId: document,
  relation: 'folder',
  subjectType: 'folder',
  subjectId: hotFolder,
  subjectRelation: '',
}))

interface Held {
  relation: string
  subject_type: string
  subject_id: string
  subject_relation: string
  tuples: number
}

async function placedInKeymaker(server: Exclude<Server, 'bare'>): Promise<Held[]> {
  await loadThroughWrite(serviceUrl, serviceToken, inFolder)
  return onAdmin<Held>(
    databaseUrl(adminUrl, databaseOf(server)),
    `SELECT relation, subject_type, subject_id, subject_relation, count(*)::int AS tuples FROM tuples
      WHERE object_type = 'document' AND starts_with(object_id, 'hot_') AND ${alive}
      GROUP BY relation, subject_type, subject_id, subject_relation`,
  )
}

async function placedInSpiceDb(): Promise<Held[]> {
  const client = spiceDbClient(serviceToken)
  try {
    await touchInSpiceDb(client, inFolder)
    const held = new Map<string, Held>()
    for (const { relation, subjectType, subjectId, subjectRelation } of await documentsHeld(client, 'hot_')) {
      const key = JSON.stringify([relation, subjectType, subjectId, subjectRelation])
      const counted = held.get(key) ?? { relation, subject_type: subjectType, subject_id: subjectId, subject_relation: subjectRelation, tuples: 0 }
      held.set(key, { ...counted, tuples: counted.tuples + 1 })
    }
    return [...held.values()]
  } finally {
    client.close()
  }
}

async function placeHotDocuments(server: Exclude<Server, 'bare'>): Promise<void> {
  const held = 'spicedb' in server ? await placedInSpiceDb() : await placedInKeymaker(server)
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
    return accounted(lab, server, () => runHot(lab, servedBy(server), k6, rawDir), cellClock)
  })
  const { client, stats } = served.measured
  if (client.wrongAnswers > 0) throw new Error(`the service answered ${String(client.wrongAnswers)} of the hot ${cell.target}'s checks unlike the oracle`)
  const { warmUp, bursts, ...checks } = client
  const summaries = serverSummariesOf(server, served.measured)
  const notValid = joinedReasons([hotNotValidBecause(client, cell.target, serverStatsMissing(summaries)), generatorNotValidBecause(served.quiet)])
  return {
    result: {
      ...servedRunOf(lab.commit, startedAt, served),
      cell,
      valid: notValid === undefined,
      notValid,
      checks,
      ...summaries,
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
