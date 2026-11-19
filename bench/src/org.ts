import { mkdir, writeFile } from 'node:fs/promises'
import { hotDocuments, hotFolder, hotSubjects, oracleEvery, orgCheck, type OrgPair } from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { type ClientResult, hotFolderRate, hotFolderSeconds, type OrgCell, runOrg, type WriteClient } from './k6.ts'
import { type Lab, serviceToken, serviceUrl } from './lab.ts'
import type { StepReading } from './ladder.ts'
import { rawPath } from './paths.ts'
import type { CacheOccupancy } from '@keymaker/service/check/checker'
import type { QuietRun, Sampling } from './sampling.ts'
import { accounted, joinedReasons, measuredOn, notValidBecause, onServer, type Server, writesNotValidBecause } from './stage.ts'
import type { Level, RunStats } from './stats.ts'
import { orgReads, orgWorldName } from './worlds.ts'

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
  heapPerEntryBytes: number | undefined
}

export interface OrgResult {
  cell: OrgCell
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  valid: boolean
  allowedShare: number
  checks: ClientResult | undefined
  writes: WriteClient['writes'] & { perSecond: number }
  service: ServiceSummary | undefined
  caches: CacheGrowth | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number; memoryBytes: number }
}

interface Asked {
  resource: string
  permission: string
  subject: string
}

const oracleConcurrency = 8
const oracleServer: Server = { service: { world: orgWorldName, switches: { checkCaches: false, groupMode: 'walk' } } }

function orgServer({ freshness, dedup }: OrgCell): Server {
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

async function hotAnswers(): Promise<{ 'hot-document': boolean[][]; 'hot-folder': boolean[] }> {
  const sampledUsers = Array.from({ length: hotSubjects / oracleEvery }, (_, sample) => userAt(sample * oracleEvery))
  const byDocument: boolean[][] = []
  for (const document of hotDocuments) byDocument.push(await oracleAnswers(sampledUsers.map((user) => orgCheck([document, user]))))
  const batchUsers = Array.from({ length: hotFolderRate * hotFolderSeconds }, (_, batch) => userAt(batch))
  const inFolder = await oracleAnswers(batchUsers.map((user) => ({ resource: `folder:${hotFolder}`, permission: 'view', subject: `user:${user}` })))
  return { 'hot-document': byDocument, 'hot-folder': inFolder }
}

export async function orgQuestionsIn(lab: Lab, dir: string, needs: OrgNeeds): Promise<OrgQuestions> {
  const { questions, writerFolders } = needs.questions > 0 ? orgReads(needs.questions) : { questions: [], writerFolders: [] }
  const pairs = questions.map(({ document, user }): OrgPair => [document, user])
  const { expected, hot } = await onServer(lab, oracleServer, async () => ({
    expected: await oracleAnswers(pairs.filter((_, index) => index % oracleEvery === 0).map(orgCheck)),
    hot: needs.hot ? await hotAnswers() : {},
  }))
  await mkdir(rawPath(dir), { recursive: true })
  const files = { questions: pairs, expected, folders: writerFolders, ...hot }
  await Promise.all(Object.entries(files).map(([name, list]) => writeFile(`${rawPath(dir)}${name}.json`, JSON.stringify(list))))
  return { dir, expected }
}

export function cacheGrowthOf({ checks, heapUsedBytes }: RunStats): CacheGrowth {
  const added = checks.occupancy.change.answerEntries + checks.occupancy.change.sharedReadSubjects
  return { occupancy: checks.occupancy, heapUsedBytes, heapPerEntryBytes: added > 0 ? heapUsedBytes.change / added : undefined }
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
  cell: OrgCell,
  questions: OrgQuestions,
  rawDir: string,
  cellClock?: number,
): Promise<{ result: OrgResult; stats: RunStats | undefined }> {
  const server = orgServer(cell)
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, () =>
    accounted(lab, server, () => runOrg(lab, cell, questions.dir, rawDir), cellClock),
  )
  const { client, stats } = measured
  if (client.reads !== undefined && client.reads.wrongAnswers > 0) {
    throw new Error(`the service answered ${String(client.reads.wrongAnswers)} of org's sampled checks unlike the oracle`)
  }
  return {
    result: {
      cell,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: measured.busyCores,
      generatorCores: measured.generatorCores,
      clockReference: measured.reference,
      valid: orgNotValidBecause(client, stats === undefined) === undefined,
      allowedShare: allowedShareOf(questions, cell),
      checks: client.reads,
      writes: { ...client.writes, perSecond: client.writes.requests / cell.seconds },
      service: stats === undefined ? undefined : summaryOf(stats, measured.serverMemoryBytes),
      caches: stats === undefined ? undefined : cacheGrowthOf(stats),
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6, memoryBytes: measured.postgresMemoryBytes },
    },
    stats,
  }
}

export function orgUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  cell: OrgCell,
  questions: OrgQuestions,
  rawDir: string,
  cellClock?: number,
): Promise<Outcome<{ result: OrgResult; stats: RunStats | undefined }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runOrgCell(lab, sampling, cell, questions, attemptDir, cellClock))
}
