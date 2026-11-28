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
  orgQuestionRange,
  orgSampled,
  type QuestionKind,
} from '../k6/keys.ts'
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
import { fieldsOf } from './json.ts'
import { type ClientResult, type FreshClient, type Freshness, orgAskingOf, type OrgCell, type OrgClient, questionsFor, runOrg, type WriteClient } from './k6.ts'
import { type Lab, serviceToken, serviceUrl } from './lab.ts'
import { generatorReading, type StepReading } from './ladder.ts'
import { rawPath } from './paths.ts'
import type { CacheOccupancy } from '@keymaker/service/check/checker'
import type { Sampling } from './sampling.ts'
import type { Scripted } from './scripts.ts'
import { type SpiceDbArm, spiceDbSettingsOf } from './spicedb-arms.ts'
import {
  accounted,
  generatorNotValidBecause,
  joinedReasons,
  measuredOn,
  notValidBecause,
  onServer,
  servedBy,
  type Server,
  writesNotValidBecause,
} from './stage.ts'
import type { Level, RunStats } from './stats.ts'
import { orgReads, type OrgSizes, orgWorldName } from './worlds.ts'

export interface OrgQuestions {
  dir: string
  expected: (boolean | null)[]
}

export interface OrgNeeds {
  questions: number
  askings: OrgAsking[]
  hot: boolean
}

export interface CacheGrowth {
  occupancy: Level<CacheOccupancy>
  heapUsedBytes: Level<number>
  evicted: { answers: boolean; sharedReads: boolean }
}

export interface FreshResult {
  checks: ClientResult | undefined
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
  spiceDb: SpiceDbSummary | undefined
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

export function orgServer(freshness: Freshness, dedup: boolean, spiceDb: SpiceDbArm | undefined): Exclude<Server, 'bare'> {
  const quantumMs = freshness === 'fully_consistent' ? undefined : freshness.quantumMs
  if (spiceDb !== undefined) {
    if (!dedup) throw new Error("SpiceDB always folds identical concurrent dispatches into one, so a SpiceDB cell can't turn deduplication off")
    return { spicedb: { world: orgWorldName, settings: spiceDbSettingsOf(spiceDb, quantumMs, true) } }
  }
  const quantum = quantumMs === undefined ? {} : { quantumMs }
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

export function orgNeedsOfCells(cells: readonly OrgCell[], hot: boolean): OrgNeeds {
  return { questions: Math.max(0, ...cells.map(questionsFor)), askings: cells.map(orgAskingOf), hot }
}

export function sampledQuestions({ questions, askings }: Pick<OrgNeeds, 'questions' | 'askings'>): number[] {
  return Array.from({ length: questions }, (_, index) => index).filter(
    (index) => index % oracleEvery === 0 || askings.some((asking) => orgSampled(asking, index)),
  )
}

export interface OrgReadsPlan {
  pairs: OrgPair[]
  sampled: number[]
  writerFolders: string[]
  hot: boolean
}

export function orgReadsPlan(needs: OrgNeeds, sizes?: OrgSizes): OrgReadsPlan {
  const { questions, writerFolders } = needs.questions > 0 ? orgReads(needs.questions, sizes) : { questions: [], writerFolders: [] }
  return { pairs: questions.map(({ document, user }): OrgPair => [document, user]), sampled: sampledQuestions(needs), writerFolders, hot: needs.hot }
}

export function oracleQuestionsOf({ pairs, sampled, hot }: OrgReadsPlan): Asked[] {
  const chosen = new Set(sampled)
  const asked = pairs.flatMap((pair, index) => (chosen.has(index) ? [orgCheck(pair)] : []))
  if (!hot) return asked
  return [
    ...asked,
    ...hotDocuments.flatMap((document) => sampledHotUsers.map((user) => orgCheck([document, user]))),
    ...hotFolderUsers.map((user) => ({ resource: `folder:${hotFolder}`, permission: 'view', subject: `user:${user}` })),
  ]
}

export function readsFilesOf({ pairs, sampled, writerFolders, hot }: OrgReadsPlan, answers: readonly boolean[]) {
  const hotAsked = hot ? hotDocuments.length * sampledHotUsers.length + hotFolderUsers.length : 0
  if (answers.length !== sampled.length + hotAsked) {
    throw new Error(
      `the oracle answered ${String(answers.length)} questions, where ${String(sampled.length)} sampled and ${String(hotAsked)} hot ones were asked`,
    )
  }
  const answerAt = new Map(sampled.map((index, sample) => [index, answers[sample]]))
  const expected = pairs.map((_, index) => answerAt.get(index) ?? null)
  const hotFrom = sampled.length
  const perDocument = sampledHotUsers.length
  const hotFiles = hot
    ? {
        'hot-document': hotDocuments.map((_, index) => answers.slice(hotFrom + index * perDocument, hotFrom + (index + 1) * perDocument)),
        'hot-folder': answers.slice(hotFrom + hotDocuments.length * perDocument),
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

export function allowedShareOf({ expected }: OrgQuestions, asking: OrgAsking, kind: QuestionKind): number {
  const { from, count } = orgQuestionRange(asking, kind, 'measured')
  const samples = Array.from({ length: count }, (_, iteration) => from + iteration)
    .filter((index) => orgSampled(asking, index))
    .map((index) => {
      const answer = expected[index]
      if (typeof answer !== 'boolean') throw new Error(`the oracle has no answer for question ${String(index)}, which this cell samples`)
      return answer
    })
  return samples.filter(Boolean).length / samples.length
}

function freshNotValidBecause(fresh: FreshClient | undefined, freshShare: number): string | undefined {
  if (fresh === undefined) return freshShare > 0 ? 'no fresh iterations ran' : undefined
  const { checks, writes } = fresh
  const unchecked = writes.requests - writes.failedRequests - (checks?.requests ?? 0)
  const reasons = joinedReasons([
    writesNotValidBecause(writes),
    checks === undefined ? undefined : notValidBecause(checks, false),
    unchecked > 0 ? `${String(unchecked)} writes sent no check` : undefined,
  ])
  return reasons === undefined ? undefined : `fresh iterations: ${reasons}`
}

export function orgNotValidBecause(
  { writes, reads, fresh }: OrgClient,
  { freshShare }: Pick<OrgCell, 'freshShare'>,
  statsReadFailed: boolean,
): string | undefined {
  return joinedReasons([
    reads === undefined ? 'no checks ran' : notValidBecause(reads, statsReadFailed),
    writesNotValidBecause(writes),
    freshNotValidBecause(fresh, freshShare),
  ])
}

export function orgStepReading(result: OrgResult): StepReading {
  const { cell, writes, checks, fresh, generatorCores, quiet } = result
  return {
    ...generatorReading(orgNotValidBecause({ writes, reads: checks, fresh }, cell, serverStatsMissing(result)), quiet),
    p99Ms: checks?.p99Ms ?? Number.NaN,
    generatorCores,
  }
}

export async function runOrgCell(
  lab: Lab,
  sampling: Sampling,
  { run: { org: cell }, k6 }: Scripted<{ org: OrgCell }>,
  questions: OrgQuestions,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: OrgResult; stats: RunStats | undefined }> {
  const server = orgServer(cell.freshness, cell.dedup, cell.spiceDb)
  const startedAt = new Date().toISOString()
  const served = await measuredOn(lab, sampling, server, rawDir, () => accounted(lab, server, () => runOrg(lab, servedBy(server), k6, rawDir), cellClock))
  const { client, stats } = served.measured
  const wrongAnswers = (client.reads?.wrongAnswers ?? 0) + (client.fresh?.checks?.wrongAnswers ?? 0)
  if (wrongAnswers > 0) throw new Error(`the service answered ${String(wrongAnswers)} of org's sampled checks unlike the oracle`)
  const asking = orgAskingOf(cell)
  const summaries = serverSummariesOf(server, served.measured)
  return {
    result: {
      ...servedRunOf(lab.commit, startedAt, served),
      cell,
      ...summaries,
      valid: joinedReasons([orgNotValidBecause(client, cell, serverStatsMissing(summaries)), generatorNotValidBecause(served.quiet)]) === undefined,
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
