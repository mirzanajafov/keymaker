import { mkdir, writeFile } from 'node:fs/promises'
import { oracleEvery, orgCheck, type OrgPair } from '../k6/keys.ts'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { type ClientResult, type OrgCell, runOrg, type WriteClient } from './k6.ts'
import { type Lab, serviceToken, serviceUrl } from './lab.ts'
import type { StepReading } from './ladder.ts'
import { rawPath } from './paths.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import type { Scripted } from './scripts.ts'
import { accounted, joinedReasons, measuredOn, notValidBecause, onServer, type Server, writesNotValidBecause } from './stage.ts'
import type { RunStats } from './stats.ts'
import { orgReads, orgWorldName } from './worlds.ts'

export interface OrgQuestions {
  dir: string
  expected: boolean[]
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
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number; memoryBytes: number }
}

const oracleConcurrency = 8
const oracleServer: Server = { service: { world: orgWorldName, switches: { checkCaches: false, groupMode: 'walk' } } }

function orgServer({ quantumMs, dedup }: OrgCell): Server {
  return { service: { world: orgWorldName, switches: { checkCaches: true, groupMode: 'index', checkDedup: dedup, quantumMs } } }
}

async function oracleAnswer(question: OrgPair): Promise<boolean> {
  const response = await fetch(`${serviceUrl}/v1/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken}` },
    body: JSON.stringify({ ...orgCheck(question), consistency: { mode: 'fully_consistent' } }),
  })
  const body = await response.text()
  const asked = `the oracle's check of ${question.join(' by ')}`
  if (!response.ok) throw new Error(`${asked} answered ${String(response.status)}: ${body}`)
  const parsed: unknown = JSON.parse(body)
  const { allowed } = fieldsOf(parsed)
  if (typeof allowed !== 'boolean') throw new Error(`${asked} came back without an answer: ${body}`)
  return allowed
}

export async function orgQuestionsIn(lab: Lab, dir: string, count: number): Promise<OrgQuestions> {
  const { questions, writerFolders } = orgReads(count)
  const pairs = questions.map(({ document, user }): OrgPair => [document, user])
  const pending = pairs.filter((_, index) => index % oracleEvery === 0).entries()
  const expected = await onServer(lab, oracleServer, async () => {
    const answers: boolean[] = []
    const worker = async () => {
      for (const [index, pair] of pending) answers[index] = await oracleAnswer(pair)
    }
    await Promise.all(Array.from({ length: oracleConcurrency }, worker))
    return answers
  })
  await mkdir(rawPath(dir), { recursive: true })
  const files = { questions: pairs, expected, folders: writerFolders }
  await Promise.all(Object.entries(files).map(([name, list]) => writeFile(`${rawPath(dir)}${name}.json`, JSON.stringify(list))))
  return { dir, expected }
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
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, () => accounted(lab, server, () => runOrg(lab, k6, rawDir), cellClock))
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
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6, memoryBytes: measured.postgresMemoryBytes },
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
