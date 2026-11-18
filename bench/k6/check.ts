import { check } from 'k6'
import encoding from 'k6/encoding'
import http from 'k6/http'
import type { ConstantArrivalRateScenario, Options, SharedIterationsScenario } from 'k6/options'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

const warmUpVus = 50
const measuredVus = 200
const settledAfterMs = 200

function setting(name: string): string {
  const value = __ENV[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

const serviceUrl = setting('SERVICE_URL')
const authorization = `Bearer ${setting('SERVICE_TOKEN')}`
const allowed = setting('ALLOWED') === 'true'
const question = JSON.stringify({ resource: setting('RESOURCE'), permission: setting('PERMISSION'), subject: setting('SUBJECT') })
const rate = Number(setting('RATE'))
const warmUpMs = Number(setting('WARM_UP_SECONDS')) * 1000
const measuredMs = Number(setting('SECONDS')) * 1000

function arrivals(startMs: number, durationMs: number, vus: number): ConstantArrivalRateScenario {
  return {
    executor: 'constant-arrival-rate',
    exec: 'ask',
    rate,
    timeUnit: '1s',
    startTime: `${String(startMs)}ms`,
    duration: `${String(durationMs)}ms`,
    preAllocatedVUs: vus,
    maxVUs: vus,
  }
}

function statsRead(exec: string, startMs: number): SharedIterationsScenario {
  return { executor: 'shared-iterations', exec, vus: 1, iterations: 1, startTime: `${String(startMs)}ms` }
}

export const options: Options = {
  scenarios: {
    warmUp: arrivals(0, warmUpMs, warmUpVus),
    statsBefore: statsRead('statsBefore', warmUpMs),
    measured: arrivals(warmUpMs, measuredMs, measuredVus),
    statsAfter: statsRead('statsAfter', warmUpMs + measuredMs + settledAfterMs),
  },
  thresholds: {
    'http_req_duration{scenario:measured}': ['max>=0'],
    'http_reqs{scenario:measured}': ['count>=0'],
    'http_req_failed{scenario:measured}': ['rate>=0'],
    'dropped_iterations{scenario:measured}': ['count>=0'],
  },
  summaryTrendStats: ['med', 'p(99)', 'p(99.9)', 'max'],
}

export function ask(): void {
  const response = http.post(`${serviceUrl}/v1/check`, question, { headers: { 'content-type': 'application/json', authorization } })
  check(response, { 'answered as the world says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

function logStats(edge: string): void {
  const response = http.get(`${serviceUrl}/internal/stats`, { headers: { authorization } })
  console.log(`keymaker-stats ${edge} ${String(Date.now())} ${encoding.b64encode(typeof response.body === 'string' ? response.body : '')}`)
}

export function statsBefore(): void {
  logStats('before')
}

export function statsAfter(): void {
  logStats('after')
}

export function handleSummary({ metrics }: Summary): Record<string, string> {
  const values = (name: string) => metrics[name]?.values ?? {}
  return {
    stdout: JSON.stringify({
      latencyMs: values('http_req_duration{scenario:measured}'),
      requests: values('http_reqs{scenario:measured}').count ?? 0,
      failedRequests: values('http_req_failed{scenario:measured}').passes ?? 0,
      wrongAnswers: values('checks').fails ?? 0,
      dropped: values('dropped_iterations{scenario:measured}').count ?? 0,
    }),
  }
}
