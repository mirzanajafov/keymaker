import { readFile } from 'node:fs/promises'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { bareUrlInLab, type Lab, serviceToken, serviceUrlInLab } from './lab.ts'
import type { Window } from './quiet.ts'
import { rawPath } from './paths.ts'
import { parseStats } from './stats.ts'
import type { Question } from './worlds.ts'

export interface ExpectedAnswer extends Question {
  allowed: boolean
}

export interface ClientResult {
  p50Ms: number
  p99Ms: number
  p999Ms: number
  maxMs: number
  requests: number
  failedRequests: number
  wrongAnswers: number
  dropped: number
}

export interface StatsRead {
  at: number
  stats: ServiceStats | undefined
}

export interface ServiceRun<C> {
  client: C
  before: StatsRead
  after: StatsRead
  startedAt: number
  endedAt: number
}

export type ChecksRun = ServiceRun<ClientResult>

export interface Latencies {
  p50Ms: number
  p99Ms: number
  p999Ms: number
  maxMs: number
}

export interface WriteClient {
  writes: Latencies & { requests: number; failedRequests: number; wholeRun: number }
  reads: ClientResult | undefined
}

export interface WriteLoad {
  writers: number
  tuplesPerWrite: number
  seconds: number
  readsRate?: number
}

const warmUpSeconds = 2

function number(fields: Record<string, unknown>, name: string): number {
  const value = fields[name]
  if (typeof value !== 'number') throw new Error(`k6's summary has no number ${name}: ${JSON.stringify(fields)}`)
  return value
}

function latenciesIn(fields: Record<string, unknown>): Latencies {
  const latency = fieldsOf(fields.latencyMs)
  return { p50Ms: number(latency, 'med'), p99Ms: number(latency, 'p(99)'), p999Ms: number(latency, 'p(99.9)'), maxMs: number(latency, 'max') }
}

function clientIn(fields: Record<string, unknown>): ClientResult {
  return {
    ...latenciesIn(fields),
    requests: number(fields, 'requests'),
    failedRequests: number(fields, 'failedRequests'),
    wrongAnswers: number(fields, 'wrongAnswers'),
    dropped: number(fields, 'dropped'),
  }
}

export function parseK6Summary(text: string): ClientResult {
  const parsed: unknown = JSON.parse(text)
  return clientIn(fieldsOf(parsed))
}

export function parseWriteSummary(text: string): WriteClient {
  const parsed: unknown = JSON.parse(text)
  const { writes, reads } = fieldsOf(parsed)
  const written = fieldsOf(writes)
  const asked = fieldsOf(reads)
  return {
    writes: {
      ...latenciesIn(written),
      requests: number(written, 'requests'),
      failedRequests: number(written, 'failedRequests'),
      wholeRun: number(written, 'wholeRun'),
    },
    reads: number(asked, 'requests') === 0 ? undefined : clientIn(asked),
  }
}

export interface EdgeRead {
  at: number
  payload: string
}

export interface Measured<C> {
  client: C
  before: EdgeRead
  after: EdgeRead
  startedAt: number
  endedAt: number
}

export type EmptyTarget = 'nest' | 'fastify'

export type RequestLog = 'kept' | 'dropped'

export function edgeLogged(consoleText: string, edge: 'before' | 'after'): EdgeRead {
  const [, at, encoded] = new RegExp(`keymaker-edge ${edge} (\\d+) ([A-Za-z0-9+/=]*)`).exec(consoleText) ?? []
  if (at === undefined || encoded === undefined) throw new Error(`k6 logged no read from ${edge} the measured part:\n${consoleText}`)
  return { at: Number(at), payload: Buffer.from(encoded, 'base64').toString('utf8') }
}

async function runK6<C>(
  lab: Lab,
  script: string,
  settings: Record<string, string>,
  seconds: number,
  rawDir: string,
  requests: RequestLog,
  parse: (summary: string) => C,
): Promise<Measured<C>> {
  const all = { ...settings, SERVICE_TOKEN: serviceToken, WARM_UP_SECONDS: String(warmUpSeconds), SECONDS: String(seconds) }
  const startedAt = Date.now()
  const output = await lab.k6([
    'run',
    '--quiet',
    ...(requests === 'kept' ? ['--out', `json=/raw/${rawDir}/requests.json.gz`] : []),
    '--console-output',
    `/raw/${rawDir}/k6-console.log`,
    ...Object.entries(all).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    `/scripts/${script}`,
  ])
  const consoleText = await readFile(`${rawPath(rawDir)}k6-console.log`, 'utf8')
  return { client: parse(output), before: edgeLogged(consoleText, 'before'), after: edgeLogged(consoleText, 'after'), startedAt, endedAt: Date.now() }
}

function questionSettings(question: ExpectedAnswer): Record<string, string> {
  return {
    SERVICE_URL: serviceUrlInLab,
    RESOURCE: question.resource,
    PERMISSION: question.permission,
    SUBJECT: question.subject,
    ALLOWED: String(question.allowed),
  }
}

function withStats<C>({ before, after, ...run }: Measured<C>): ServiceRun<C> {
  const read = ({ at, payload }: EdgeRead): StatsRead => ({ at, stats: payload === '' ? undefined : parseStats(payload) })
  return { ...run, before: read(before), after: read(after) }
}

export async function runChecks(lab: Lab, question: ExpectedAnswer, rate: number, seconds: number, rawDir: string, requests: RequestLog): Promise<ChecksRun> {
  return withStats(await runK6(lab, 'check.ts', { ...questionSettings(question), RATE: String(rate) }, seconds, rawDir, requests, parseK6Summary))
}

export async function runWrites(lab: Lab, load: WriteLoad, question: ExpectedAnswer, rawDir: string): Promise<ServiceRun<WriteClient>> {
  const settings = {
    ...questionSettings(question),
    WRITERS: String(load.writers),
    TUPLES: String(load.tuplesPerWrite),
    READS_RATE: String(load.readsRate ?? 0),
  }
  return withStats(await runK6(lab, 'write.ts', settings, load.seconds, rawDir, 'dropped', parseWriteSummary))
}

export function runEmpty(lab: Lab, target: EmptyTarget, rate: number, seconds: number, rawDir: string): Promise<Measured<ClientResult>> {
  const urls =
    target === 'nest'
      ? { URL: `${serviceUrlInLab}/internal/empty`, CPU_URL: `${serviceUrlInLab}/internal/stats` }
      : { URL: `${bareUrlInLab}/empty`, CPU_URL: `${bareUrlInLab}/cpu` }
  return runK6(lab, 'empty.ts', { ...urls, RATE: String(rate) }, seconds, rawDir, 'kept', parseK6Summary)
}

export function measuredWindow(
  run: { before: { at: number }; after: { at: number }; startedAt: number; endedAt: number },
  { offsetMs, uncertaintyMs }: ClockOffset,
): Window {
  const window = { startedAt: run.before.at - offsetMs, endedAt: run.after.at - offsetMs }
  const warmUpMs = warmUpSeconds * 1000
  if (window.startedAt < run.startedAt + warmUpMs - uncertaintyMs || window.endedAt > run.endedAt + uncertaintyMs) {
    throw new Error(
      `with the VM's clock ${String(Math.round(offsetMs))} ms off Windows', k6's reads at the measured part's edges land at ${String(window.startedAt)} and ${String(window.endedAt)}, outside its run from ${String(run.startedAt)} to ${String(run.endedAt)} and past its warm-up`,
    )
  }
  return window
}
