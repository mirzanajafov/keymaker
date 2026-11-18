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

export interface ChecksRun {
  client: ClientResult
  before: ServiceStats
  after: ServiceStats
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

export function statsLogged(consoleText: string, edge: 'before' | 'after'): ServiceStats {
  const encoded = new RegExp(`keymaker-stats ${edge} ([A-Za-z0-9+/=]+)`).exec(consoleText)?.[1]
  if (encoded === undefined) throw new Error(`k6 logged no stats from ${edge} the measured part:\n${consoleText}`)
  return parseStats(Buffer.from(encoded, 'base64').toString('utf8'))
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
  return { client: parseK6Summary(output), before: statsLogged(consoleText, 'before'), after: statsLogged(consoleText, 'after') }
}
