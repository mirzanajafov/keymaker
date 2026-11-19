import encoding from 'k6/encoding'
import type { ConstantArrivalRateScenario, ConstantVUsScenario, Options, SharedIterationsScenario } from 'k6/options'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

interface Schedule {
  warmUpMs: number
  measuredMs: number
}

const warmUpVus = 50
const measuredVus = 200
const churnVus = 10
const settledAfterMs = 200
const summaryTrendStats = ['med', 'p(99)', 'p(99.9)', 'max']

export function setting(name: string): string {
  const value = __ENV[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

const at = (ms: number) => `${String(ms)}ms`

function schedule(): Schedule {
  return { warmUpMs: Number(setting('WARM_UP_SECONDS')) * 1000, measuredMs: Number(setting('SECONDS')) * 1000 }
}

function arrivals(exec: string, rate: number, startMs: number, durationMs: number, vus: number): ConstantArrivalRateScenario {
  return { executor: 'constant-arrival-rate', exec, rate, timeUnit: '1s', startTime: at(startMs), duration: at(durationMs), preAllocatedVUs: vus, maxVUs: vus }
}

function edges({ warmUpMs, measuredMs }: Schedule): Record<string, SharedIterationsScenario> {
  const edge = (exec: string, startMs: number): SharedIterationsScenario => ({
    executor: 'shared-iterations',
    exec,
    vus: 1,
    iterations: 1,
    startTime: at(startMs),
  })
  return { edgeBefore: edge('edgeBefore', warmUpMs), edgeAfter: edge('edgeAfter', warmUpMs + measuredMs + settledAfterMs) }
}

function counted(scenario: string): Record<string, string[]> {
  return {
    [`http_req_duration{scenario:${scenario}}`]: ['max>=0'],
    [`http_reqs{scenario:${scenario}}`]: ['count>=0'],
    [`http_req_failed{scenario:${scenario}}`]: ['rate>=0'],
    [`dropped_iterations{scenario:${scenario}}`]: ['count>=0'],
  }
}

export function measuredOptions(exec: string): Options {
  const rate = Number(setting('RATE'))
  const times = schedule()
  return {
    scenarios: {
      warmUp: arrivals(exec, rate, 0, times.warmUpMs, warmUpVus),
      measured: arrivals(exec, rate, times.warmUpMs, times.measuredMs, measuredVus),
      ...edges(times),
    },
    thresholds: counted('measured'),
    summaryTrendStats,
  }
}

export function writeOptions(): Options {
  const writers = Number(setting('WRITERS'))
  const readsRate = Number(setting('READS_RATE'))
  const times = schedule()
  const writing = (startMs: number, durationMs: number, gracefulStop: string): ConstantVUsScenario => ({
    executor: 'constant-vus',
    exec: 'write',
    vus: writers,
    startTime: at(startMs),
    duration: at(durationMs),
    gracefulStop,
  })
  return {
    scenarios: {
      warmUp: writing(0, times.warmUpMs, '0s'),
      measured: writing(times.warmUpMs, times.measuredMs, '30s'),
      ...edges(times),
      ...readsBeside(readsRate, times),
    },
    thresholds: writeThresholds(readsRate),
    summaryTrendStats,
  }
}

export function churnOptions(): Options {
  const writesRate = Number(setting('WRITES_RATE'))
  const readsRate = Number(setting('READS_RATE'))
  const times = schedule()
  return {
    scenarios: {
      warmUp: arrivals('write', writesRate, 0, times.warmUpMs, churnVus),
      measured: arrivals('write', writesRate, times.warmUpMs, times.measuredMs, churnVus),
      ...edges(times),
      ...readsBeside(readsRate, times),
    },
    thresholds: writeThresholds(readsRate),
    summaryTrendStats,
  }
}

function readsBeside(readsRate: number, times: Schedule): Record<string, ConstantArrivalRateScenario> {
  if (readsRate === 0) return {}
  return {
    readsWarmUp: arrivals('ask', readsRate, 0, times.warmUpMs, warmUpVus),
    reads: arrivals('ask', readsRate, times.warmUpMs, times.measuredMs, measuredVus),
  }
}

function writeThresholds(readsRate: number): Record<string, string[]> {
  return {
    ...counted('measured'),
    ...(readsRate > 0 ? counted('reads') : {}),
    'http_reqs{kind:write}': ['count>=0'],
    'http_req_failed{kind:write}': ['rate>=0'],
  }
}

export function logEdge(edge: 'before' | 'after', payload: string): void {
  console.log(`keymaker-edge ${edge} ${String(Date.now())} ${encoding.b64encode(payload)}`)
}

function valuesIn({ metrics }: Summary): (name: string) => Partial<Record<string, number>> {
  return (name) => metrics[name]?.values ?? {}
}

export function summarize(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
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

export function summarizeWrites(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return {
    stdout: JSON.stringify({
      writes: {
        latencyMs: values('http_req_duration{scenario:measured}'),
        requests: values('http_reqs{scenario:measured}').count ?? 0,
        failedRequests: values('http_req_failed{scenario:measured}').passes ?? 0,
        dropped: values('dropped_iterations{scenario:measured}').count ?? 0,
        succeededWholeRun: (values('http_reqs{kind:write}').count ?? 0) - (values('http_req_failed{kind:write}').passes ?? 0),
      },
      reads: {
        latencyMs: values('http_req_duration{scenario:reads}'),
        requests: values('http_reqs{scenario:reads}').count ?? 0,
        failedRequests: values('http_req_failed{scenario:reads}').passes ?? 0,
        wrongAnswers: values('checks').fails ?? 0,
        dropped: values('dropped_iterations{scenario:reads}').count ?? 0,
      },
    }),
  }
}
