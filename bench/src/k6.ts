import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { fieldsOf } from './json.ts'
import { type Lab, serviceToken, serviceUrlInLab } from './lab.ts'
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
}

const warmUpSeconds = 2
const clockSkewMs = 2000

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
  const endedAt = Date.now()
  const before = statsLogged(consoleText, 'before')
  const after = statsLogged(consoleText, 'after')
  if (before.at < startedAt - clockSkewMs || after.at > endedAt + clockSkewMs) {
    throw new Error(
      `k6 read the stats at ${String(before.at)} and ${String(after.at)}, outside the run from ${String(startedAt)} to ${String(endedAt)}, so the VM's clock is off`,
    )
  }
  return { client: parseK6Summary(output), before, after }
}
