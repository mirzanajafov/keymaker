import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { type Lab, serviceToken, serviceUrlInLab } from './lab.ts'
import type { Window } from './quiet.ts'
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
  stats: ServiceStats
}

export interface ChecksRun {
  client: ClientResult
  before: StatsRead
  after: StatsRead
  startedAt: number
  endedAt: number
}

const warmUpSeconds = 2

function number(fields: Record<string, unknown>, name: string): number {
  const value = fields[name]
  if (typeof value !== 'number') throw new Error(`k6's summary has no number ${name}: ${JSON.stringify(fields)}`)
  return value
}

export function parseK6Summary(text: string): ClientResult {
  const parsed: unknown = JSON.parse(text)
  const summary = fieldsOf(parsed)
  const latency = fieldsOf(summary.latencyMs)
  return {
    p50Ms: number(latency, 'med'),
    p99Ms: number(latency, 'p(99)'),
    p999Ms: number(latency, 'p(99.9)'),
    maxMs: number(latency, 'max'),
    requests: number(summary, 'requests'),
    failedRequests: number(summary, 'failedRequests'),
    wrongAnswers: number(summary, 'wrongAnswers'),
    dropped: number(summary, 'dropped'),
  }
}

export function statsLogged(consoleText: string, edge: 'before' | 'after'): StatsRead {
  const [, at, encoded] = new RegExp(`keymaker-stats ${edge} (\\d+) ([A-Za-z0-9+/=]+)`).exec(consoleText) ?? []
  if (at === undefined || encoded === undefined) throw new Error(`k6 logged no stats from ${edge} the measured part:\n${consoleText}`)
  return { at: Number(at), stats: parseStats(Buffer.from(encoded, 'base64').toString('utf8')) }
}

export async function runChecks(lab: Lab, question: ExpectedAnswer, rate: number, seconds: number, rawDir: string): Promise<ChecksRun> {
  const settings = {
    SERVICE_URL: serviceUrlInLab,
    SERVICE_TOKEN: serviceToken,
    RESOURCE: question.resource,
    PERMISSION: question.permission,
    SUBJECT: question.subject,
    ALLOWED: String(question.allowed),
    RATE: String(rate),
    WARM_UP_SECONDS: String(warmUpSeconds),
    SECONDS: String(seconds),
  }
  const consoleFile = `${rawDir}/k6-console.log`
  const startedAt = Date.now()
  const output = await lab.k6([
    'run',
    '--quiet',
    '--out',
    `json=/raw/${rawDir}/requests.json.gz`,
    '--console-output',
    `/raw/${consoleFile}`,
    ...Object.entries(settings).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    '/scripts/check.ts',
  ])
  const consoleText = await readFile(fileURLToPath(new URL(`../raw/${consoleFile}`, import.meta.url)), 'utf8')
  return {
    client: parseK6Summary(output),
    before: statsLogged(consoleText, 'before'),
    after: statsLogged(consoleText, 'after'),
    startedAt,
    endedAt: Date.now(),
  }
}

export function measuredWindow(run: ChecksRun, { offsetMs, uncertaintyMs }: ClockOffset): Window {
  const window = { startedAt: run.before.at - offsetMs, endedAt: run.after.at - offsetMs }
  const warmUpMs = warmUpSeconds * 1000
  if (window.startedAt < run.startedAt + warmUpMs - uncertaintyMs || window.endedAt > run.endedAt + uncertaintyMs) {
    throw new Error(
      `with the VM's clock ${String(Math.round(offsetMs))} ms off Windows', k6's stats reads land at ${String(window.startedAt)} and ${String(window.endedAt)}, outside its run from ${String(run.startedAt)} to ${String(run.endedAt)} and past its warm-up`,
    )
  }
  return window
}
