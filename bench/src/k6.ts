import { fieldsOf } from './json.ts'
import { type Lab, serviceToken, serviceUrlInLab } from './lab.ts'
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

export async function runChecks(lab: Lab, question: ExpectedAnswer, rate: number, seconds: number, rawFile?: string): Promise<ClientResult> {
  const settings = {
    SERVICE_URL: serviceUrlInLab,
    SERVICE_TOKEN: serviceToken,
    RESOURCE: question.resource,
    PERMISSION: question.permission,
    SUBJECT: question.subject,
    ALLOWED: String(question.allowed),
    RATE: String(rate),
    DURATION: `${String(seconds)}s`,
  }
  const output = await lab.k6([
    'run',
    '--quiet',
    ...(rawFile === undefined ? [] : ['--out', `json=/raw/${rawFile}`]),
    ...Object.entries(settings).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    '/scripts/check.ts',
  ])
  return parseK6Summary(output)
}
