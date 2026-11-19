import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hotDocuments, hotFolder, hotSubjects, oracleEvery, orgCheck, type OrgPair } from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServedRun, servedRunOf } from './cell.ts'
import { fieldsOf } from './json.ts'
import { type ClientResult, hotFolderRate, hotFolderSeconds, type OrgCell, runOrg, type WriteClient } from './k6.ts'
import { type Lab, serviceToken, serviceUrl } from './lab.ts'
import type { StepReading } from './ladder.ts'
import { rawPath } from './paths.ts'
import { type CacheOccupancy, cachedAnswers, cachedSubjects } from '@keymaker/service/check/checker'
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
  atCapacity: { answers: boolean; sharedReads: boolean }
}

export interface OrgResult extends ServedRun {
  cell: OrgCell
  valid: boolean
  allowedShare: number
  checks: ClientResult | undefined
  writes: WriteClient['writes'] & { perSecond: number }
  caches: CacheGrowth | undefined
}

interface Asked {
  resource: string
  permission: string
  subject: string
}

const oracleConcurrency = 8
const oracleServer: Server = { service: { world: orgWorldName, switches: { checkCaches: false, groupMode: 'walk' } } }

export function orgServer({ freshness, dedup }: Pick<OrgCell, 'freshness' | 'dedup'>): Exclude<Server, 'bare'> {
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

const userAt = (index: number) => `u_${String(index)}`

const sampledHotUsers = Array.from({ length: hotSubjects / oracleEvery }, (_, sample) => userAt(sample * oracleEvery))
const hotFolderUsers = Array.from({ length: hotFolderRate * hotFolderSeconds }, (_, batch) => userAt(batch))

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
  const { after } = checks.occupancy
  return {
    occupancy: checks.occupancy,
    heapUsedBytes,
    atCapacity: { answers: after.answerEntries >= cachedAnswers, sharedReads: after.sharedReadWeight >= cachedSubjects },
  }
}

export function allowedShareOf({ expected }: OrgQuestions, { rate, seconds }: OrgCell): number {
  const asked = expected.slice(0, Math.ceil((rate * seconds) / oracleEvery))
  return asked.filter(Boolean).length / asked.length
}

export function orgNotValidBecause({ writes, reads }: WriteClient, statsReadFailed: boolean): string | undefined {
  return joinedReasons([reads === undefined ? 'no checks ran' : notValidBecause(reads, statsReadFailed), writesNotValidBecause(writes)])
}

export function orgStepReading({ writes, checks, service, generatorCores }: OrgResult): StepReading {
  return { notValid: orgNotValidBecause({ writes, reads: checks }, service === undefined), p99Ms: checks?.p99Ms ?? Number.NaN, generatorCores }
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
  if (client.reads !== undefined && client.reads.wrongAnswers > 0) {
    throw new Error(`the service answered ${String(client.reads.wrongAnswers)} of org's sampled checks unlike the oracle`)
  }
  return {
    result: {
      ...servedRunOf(lab.commit, startedAt, served),
      cell,
      valid: orgNotValidBecause(client, stats === undefined) === undefined,
      allowedShare: allowedShareOf(questions, cell),
      checks: client.reads,
      writes: { ...client.writes, perSecond: client.writes.requests / cell.seconds },
      caches: stats === undefined ? undefined : cacheGrowthOf(stats),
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
