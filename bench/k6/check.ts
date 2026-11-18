import { check } from 'k6'
import http from 'k6/http'
import type { Options } from 'k6/options'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

function setting(name: string): string {
  const value = __ENV[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

const url = `${setting('SERVICE_URL')}/v1/check`
const allowed = setting('ALLOWED') === 'true'
const question = JSON.stringify({ resource: setting('RESOURCE'), permission: setting('PERMISSION'), subject: setting('SUBJECT') })
const params = { headers: { 'content-type': 'application/json', authorization: `Bearer ${setting('SERVICE_TOKEN')}` } }

export const options: Options = {
  scenarios: {
    checks: {
      executor: 'constant-arrival-rate',
      rate: Number(setting('RATE')),
      timeUnit: '1s',
      duration: setting('DURATION'),
      preAllocatedVUs: 100,
      maxVUs: 1000,
    },
  },
  summaryTrendStats: ['med', 'p(99)', 'p(99.9)', 'max'],
}

export default function (): void {
  const response = http.post(url, question, params)
  check(response, { 'answered as the world says': (answer) => answer.status !== 200 || answer.json('allowed') === allowed })
}

export function handleSummary({ metrics }: Summary): Record<string, string> {
  const values = (name: string) => metrics[name]?.values ?? {}
  return {
    stdout: JSON.stringify({
      latencyMs: values('http_req_duration'),
      requests: values('http_reqs').count ?? 0,
      failedRequests: values('http_req_failed').passes ?? 0,
      wrongAnswers: values('checks').fails ?? 0,
      dropped: values('dropped_iterations').count ?? 0,
    }),
  }
}
