import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  hotDocuments,
  hotFolder,
  hotFolderBatches,
  hotSubjects,
  hotUser,
  oracleEvery,
  type OrgAsking,
  orgCheck,
  type OrgPair,
  orgQuestionAt,
} from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServedRun, servedRunOf, type ServiceSummary, serviceOf } from './cell.ts'
import { fieldsOf } from './json.ts'
import { type ClientResult, type FreshClient, orgAskingOf, type OrgCell, type OrgClient, runOrg, type WriteClient } from './k6.ts'
import { type Lab, serviceToken, serviceUrl } from './lab.ts'
import type { StepReading } from './ladder.ts'
import { rawPath } from './paths.ts'
import type { CacheOccupancy } from '@keymaker/service/check/checker'
import type { Sampling } from './sampling.ts'
import type { Scripted } from './scripts.ts'
import { accounted, joinedReasons, measuredOn, notValidBecause, onServer, type Server, writesNotValidBecause } from './stage.ts'
import type { Level, RunStats } from './stats.ts'
import { orgReads, type OrgSizes, orgWorldName } from './worlds.ts'

export interface OrgQuestions {
  dir: string
  expected: boolean[]
}

export interface OrgNeeds {
  questions: number
  hot: boolean
}

export interface CacheGrowth {
  occupancy: Level<CacheOccupancy>
  heapUsedBytes: Level<number>
  evicted: { answers: boolean; sharedReads: boolean }
}

export interface FreshResult {
  checks: ClientResult
  writes: FreshClient['writes'] & { perSecond: number }
  allowedShare: number
}

export interface OrgResult extends ServedRun {
  cell: OrgCell
  valid: boolean
  allowedShare: number
  checks: ClientResult | undefined
  writes: WriteClient['writes'] & { perSecond: number }
  fresh: FreshResult | undefined
  service: ServiceSummary | undefined
  caches: CacheGrowth | undefined
  snapshots: RunStats['checkSnapshots'] | undefined
}

interface Asked {
  resource: string
  permission: string
  subject: string
}

const oracleConcurrency = 8
const oracleServer: Server = { service: { world: orgWorldName, switches: { checkCaches: false, groupMode: 'walk' } } }

export function orgServer({ freshness, dedup }: Pick<OrgCell, 'freshness' | 'dedup'>): Extract<Server, { service: unknown }> {
  const quantum = freshness === 'fully_consistent' ? {} : { quantumMs: freshness.quantumMs }
  return { service: { world: orgWorldName, switches: { checkCaches: true, groupMode: 'index', checkDedup: dedup, ...quantum } } }
}

async function oracleAnswer(asked: Asked): Promise<boolean> {
  const response = await fetch(`${serviceUrl}/v1/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken}` },
    body: JSON.stringify({ ...asked, consistency: { mode: 'fully_consistent' } }),
  })
  const body = await response.text()
  const what = `the oracle's check of ${asked.resource}#${asked.permission}@${asked.subject}`
  if (!response.ok) throw new Error(`${what} answered ${String(response.status)}: ${body}`)
  const parsed: unknown = JSON.parse(body)
  const { allowed } = fieldsOf(parsed)
  if (typeof allowed !== 'boolean') throw new Error(`${what} came back without an answer: ${body}`)
  return allowed
}

async function oracleAnswers(questions: readonly Asked[]): Promise<boolean[]> {
  const answers: boolean[] = []
  const pending = questions.entries()
  const worker = async () => {
    for (const [index, asked] of pending) answers[index] = await oracleAnswer(asked)
  }
  await Promise.all(Array.from({ length: oracleConcurrency }, worker))
  return answers
}

const sampledHotUsers = Array.from({ length: hotSubjects / oracleEvery }, (_, sample) => hotUser(sample * oracleEvery))
const hotFolderUsers = Array.from({ length: hotFolderBatches }, (_, batch) => hotUser(batch))

export interface OrgReadsPlan {
  pairs: OrgPair[]
  writerFolders: string[]
  hot: boolean
}

export function orgReadsPlan(needs: OrgNeeds, sizes?: OrgSizes): OrgReadsPlan {
  const { questions, writerFolders } = needs.questions > 0 ? orgReads(needs.questions, sizes) : { questions: [], writerFolders: [] }
  return { pairs: questions.map(({ document, user }): OrgPair => [document, user]), writerFolders, hot: needs.hot }
}

export function oracleQuestionsOf({ pairs, hot }: OrgReadsPlan): Asked[] {
  const sampled = pairs.filter((_, index) => index % oracleEvery === 0).map(orgCheck)
  if (!hot) return sampled
  return [
    ...sampled,
    ...hotDocuments.flatMap((document) => sampledHotUsers.map((user) => orgCheck([document, user]))),
    ...hotFolderUsers.map((user) => ({ resource: `folder:${hotFolder}`, permission: 'view', subject: `user:${user}` })),
  ]
}

export function readsFilesOf({ pairs, writerFolders, hot }: OrgReadsPlan, answers: readonly boolean[]) {
  const sampled = Math.ceil(pairs.length / oracleEvery)
  const perDocument = sampledHotUsers.length
  const expected = answers.slice(0, sampled)
  const hotFiles = hot
    ? {
        'hot-document': hotDocuments.map((_, index) => answers.slice(sampled + index * perDocument, sampled + (index + 1) * perDocument)),
        'hot-folder': answers.slice(sampled + hotDocuments.length * perDocument),
      }
    : {}
  return { questions: pairs, expected, folders: writerFolders, ...hotFiles }
}

export async function writeReadsFiles(directory: string, files: ReturnType<typeof readsFilesOf>): Promise<void> {
  await mkdir(directory, { recursive: true })
  await Promise.all(Object.entries(files).map(([name, list]) => writeFile(join(directory, `${name}.json`), JSON.stringify(list))))
}

export async function orgQuestionsIn(lab: Lab, dir: string, needs: OrgNeeds): Promise<OrgQuestions> {
  const plan = orgReadsPlan(needs)
  const answers = await onServer(lab, oracleServer, () => oracleAnswers(oracleQuestionsOf(plan)))
  const files = readsFilesOf(plan, answers)
  await writeReadsFiles(rawPath(dir), files)
  return { dir, expected: files.expected }
}

export function cacheGrowthOf({ checks, heapUsedBytes }: RunStats): CacheGrowth {
  const { change } = checks.occupancy
  return { occupancy: checks.occupancy, heapUsedBytes, evicted: { answers: change.answerEvictions > 0, sharedReads: change.sharedReadEvictions > 0 } }
}

export function allowedShareOf({ expected }: OrgQuestions, asking: OrgAsking, kind: 'plain' | 'fresh'): number {
  const from = orgQuestionAt(asking, kind, 'measured', 0)
  const asked = (kind === 'plain' ? asking.rate - asking.freshRate : asking.freshRate) * asking.seconds
  const answers = expected.slice(Math.ceil(from / oracleEvery), Math.ceil((from + asked) / oracleEvery))
  return answers.filter(Boolean).length / answers.length
}

function freshNotValidBecause({ checks, writes }: FreshClient): string | undefined {
  const reasons = joinedReasons([notValidBecause(checks, false), writesNotValidBecause({ failedRequests: writes.failedRequests, dropped: 0 })])
  return reasons === undefined ? undefined : `fresh iterations: ${reasons}`
}

export function orgNotValidBecause({ writes, reads, fresh }: OrgClient, statsReadFailed: boolean): string | undefined {
  return joinedReasons([
    reads === undefined ? 'no checks ran' : notValidBecause(reads, statsReadFailed),
    writesNotValidBecause(writes),
    fresh === undefined ? undefined : freshNotValidBecause(fresh),
  ])
}

export function orgStepReading({ writes, checks, fresh, service, generatorCores }: OrgResult): StepReading {
  return { notValid: orgNotValidBecause({ writes, reads: checks, fresh }, service === undefined), p99Ms: checks?.p99Ms ?? Number.NaN, generatorCores }
}

export async function runOrgCell(
  lab: Lab,
  sampling: Sampling,
  { run: { org: cell }, k6 }: Scripted<{ org: OrgCell }>,
  questions: OrgQuestions,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: OrgResult; stats: RunStats | undefined }> {
  const server = orgServer(cell)
  const startedAt = new Date().toISOString()
  const served = await measuredOn(lab, sampling, server, () => accounted(lab, server, () => runOrg(lab, k6, rawDir), cellClock))
  const { client, stats } = served.measured
  const wrongAnswers = (client.reads?.wrongAnswers ?? 0) + (client.fresh?.checks.wrongAnswers ?? 0)
  if (wrongAnswers > 0) throw new Error(`the service answered ${String(wrongAnswers)} of org's sampled checks unlike the oracle`)
  const asking = orgAskingOf(cell)
  return {
    result: {
      ...servedRunOf(lab.commit, startedAt, served),
      cell,
      service: serviceOf(served.measured),
      valid: orgNotValidBecause(client, stats === undefined) === undefined,
      allowedShare: allowedShareOf(questions, asking, 'plain'),
      checks: client.reads,
      writes: { ...client.writes, perSecond: client.writes.requests / cell.seconds },
      fresh:
        client.fresh === undefined
          ? undefined
          : {
              checks: client.fresh.checks,
              writes: { ...client.fresh.writes, perSecond: client.fresh.writes.requests / cell.seconds },
              allowedShare: allowedShareOf(questions, asking, 'fresh'),
            },
      caches: stats === undefined ? undefined : cacheGrowthOf(stats),
      snapshots: stats?.checkSnapshots,
    },
    stats,
  }
}

export function orgUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: Scripted<{ org: OrgCell }>,
  questions: OrgQuestions,
  rawDir: string,
  cellClock?: number,
): Promise<Outcome<{ result: OrgResult; stats: RunStats | undefined }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runOrgCell(lab, sampling, cell, questions, attemptDir, cellClock))
}
