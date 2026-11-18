import encoding from 'k6/encoding'
import type { ConstantArrivalRateScenario, Options, SharedIterationsScenario } from 'k6/options'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

const warmUpVus = 50
const measuredVus = 200
const settledAfterMs = 200

export function setting(name: string): string {
  const value = __ENV[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

export function measuredOptions(exec: string): Options {
  const rate = Number(setting('RATE'))
  const warmUpMs = Number(setting('WARM_UP_SECONDS')) * 1000
  const measuredMs = Number(setting('SECONDS')) * 1000
  const arrivals = (startMs: number, durationMs: number, vus: number): ConstantArrivalRateScenario => ({
    executor: 'constant-arrival-rate',
    exec,
    rate,
    timeUnit: '1s',
    startTime: `${String(startMs)}ms`,
    duration: `${String(durationMs)}ms`,
    preAllocatedVUs: vus,
    maxVUs: vus,
  })
  const edge = (name: string, startMs: number): SharedIterationsScenario => ({
    executor: 'shared-iterations',
    exec: name,
    vus: 1,
    iterations: 1,
    startTime: `${String(startMs)}ms`,
  })
  return {
    scenarios: {
      warmUp: arrivals(0, warmUpMs, warmUpVus),
      edgeBefore: edge('edgeBefore', warmUpMs),
      measured: arrivals(warmUpMs, measuredMs, measuredVus),
      edgeAfter: edge('edgeAfter', warmUpMs + measuredMs + settledAfterMs),
    },
    thresholds: {
      'http_req_duration{scenario:measured}': ['max>=0'],
      'http_reqs{scenario:measured}': ['count>=0'],
      'http_req_failed{scenario:measured}': ['rate>=0'],
      'dropped_iterations{scenario:measured}': ['count>=0'],
    },
    summaryTrendStats: ['med', 'p(99)', 'p(99.9)', 'max'],
  }
}

export function logEdge(edge: 'before' | 'after', payload: string): void {
  console.log(`keymaker-edge ${edge} ${String(Date.now())} ${encoding.b64encode(payload)}`)
}

export function summarize({ metrics }: Summary): Record<string, string> {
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
