import encoding from 'k6/encoding'
import type { ConstantArrivalRateScenario, ConstantVUsScenario, Options, SharedIterationsScenario } from 'k6/options'
import { hotBurstNames, hotFolderDocuments, type HotTarget, hotTargetOf } from './keys.ts'
import { type Arrivals, type Burst, hotDocumentBursts, hotFolderScenarios, measuredVus, type Schedule } from './schedules.ts'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

const warmUpVus = 50
const writerVus = 10
const questionVuSeconds = { warmUp: 0.5, measured: 2 }
const settledAfterMs = 200
const summaryTrendStats = ['med', 'p(99)', 'p(99.9)', 'max']

export function setting(name: string): string {
  const value = __ENV[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

export function countSetting(name: string): number {
  const raw = setting(name)
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number of zero or more, got "${raw}"`)
  return Number(raw)
}

const at = (ms: number) => `${String(ms)}ms`

function schedule(): Schedule {
  return { warmUpMs: countSetting('WARM_UP_SECONDS') * 1000, measuredMs: countSetting('SECONDS') * 1000 }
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
  const rate = countSetting('RATE')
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
  const writers = countSetting('WRITERS')
  const readsRate = countSetting('READS_RATE')
  const asks = readsRate > 0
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
      ...(asks ? asking('ask', 'reads', readsRate, times, { warmUp: warmUpVus, measured: measuredVus }) : {}),
    },
    thresholds: writeThresholds(asks ? ['reads'] : []),
    summaryTrendStats,
  }
}

const questionVusFor = (rate: number) => ({ warmUp: Math.ceil(rate * questionVuSeconds.warmUp), measured: Math.ceil(rate * questionVuSeconds.measured) })

export function churnOptions(): Options {
  const writesRate = countSetting('WRITES_RATE')
  const questionRate = countSetting('QUESTION_RATE')
  const questionVus = questionVusFor(questionRate)
  const times = schedule()
  return {
    scenarios: {
      ...writeArrivals(writesRate, times),
      ...edges(times),
      ...asking('ask', 'reads', questionRate, times, questionVus),
      ...asking('askDenied', 'readsDenied', questionRate, times, questionVus),
    },
    thresholds: writeThresholds(['reads', 'readsDenied']),
    summaryTrendStats,
  }
}

const freshRequests = ['check', 'write'] as const

export function orgOptions(): Options {
  const times = schedule()
  const freshRate = countSetting('FRESH_RATE')
  const fresh = freshRate > 0
  return {
    scenarios: {
      ...writeArrivals(countSetting('WRITES_RATE'), times),
      ...edges(times),
      ...asking('ask', 'reads', countSetting('RATE') - freshRate, times, { warmUp: warmUpVus, measured: measuredVus }),
      ...(fresh ? asking('askFresh', 'fresh', freshRate, times, questionVusFor(freshRate)) : {}),
    },
    thresholds: { ...writeThresholds(['reads']), ...(fresh ? freshThresholds() : {}) },
    summaryTrendStats,
  }
}

function freshThresholds(): Record<string, string[]> {
  return {
    ...Object.fromEntries(
      freshRequests.flatMap((request) => [
        [`http_req_duration{scenario:fresh,fresh:${request}}`, ['max>=0']],
        [`http_reqs{scenario:fresh,fresh:${request}}`, ['count>=0']],
        [`http_req_failed{scenario:fresh,fresh:${request}}`, ['rate>=0']],
      ]),
    ),
    'dropped_iterations{scenario:fresh}': ['count>=0'],
    'checks{scenario:fresh}': ['rate>=0'],
    [`checks{scenario:${warmUpOf('fresh')}}`]: ['rate>=0'],
  }
}

export function hotTarget(): HotTarget {
  const target = hotTargetOf(setting('HOT'))
  if (target === undefined) throw new Error(`HOT must be document or folder, got "${setting('HOT')}"`)
  return target
}

const measuredHotScenarios = (target: HotTarget) => (target === 'document' ? hotBurstNames : ['measured'])

const drainedIn = (target: HotTarget) => (target === 'document' ? ['warmUp', ...hotBurstNames] : ['warmUp'])

function scenarioOf(scheduled: Burst | Arrivals): SharedIterationsScenario | ConstantArrivalRateScenario {
  if (scheduled.executor === 'arrivals') {
    const { exec, rate, startMs, durationMs, vus, tags } = scheduled
    return { ...arrivals(exec, rate, startMs, durationMs, vus), tags }
  }
  const { exec, vus, iterations, startMs, maxDurationMs, gracefulStopMs, env, tags } = scheduled
  return {
    executor: 'shared-iterations',
    exec,
    vus,
    iterations,
    startTime: at(startMs),
    maxDuration: at(maxDurationMs),
    gracefulStop: at(gracefulStopMs),
    env,
    tags,
  }
}

export function hotOptions(target: HotTarget): Options {
  const times = schedule()
  const planned = target === 'document' ? hotDocumentBursts(times) : hotFolderScenarios(times, countSetting('RATE'))
  return {
    scenarios: { ...Object.fromEntries(Object.entries(planned).map(([name, scheduled]) => [name, scenarioOf(scheduled)])), ...edges(times) },
    thresholds: {
      'http_req_duration{phase:measured}': ['max>=0'],
      'http_reqs{phase:measured}': ['count>=0'],
      'http_req_failed{phase:measured}': ['rate>=0'],
      ...Object.fromEntries(measuredHotScenarios(target).map((name) => [`dropped_iterations{scenario:${name}}`, ['count>=0']])),
      ...Object.fromEntries(
        drainedIn(target).flatMap((name) => [
          [`http_reqs{scenario:${name}}`, ['count>=0']],
          [`burst_ms{scenario:${name}}`, ['max>=0']],
        ]),
      ),
    },
    summaryTrendStats,
    batch: hotFolderDocuments.length,
    batchPerHost: hotFolderDocuments.length,
  }
}

function writeArrivals(rate: number, times: Schedule): Record<string, ConstantArrivalRateScenario> {
  return {
    warmUp: { ...arrivals('write', rate, 0, times.warmUpMs, writerVus), gracefulStop: '0s' },
    measured: arrivals('write', rate, times.warmUpMs, times.measuredMs, writerVus),
  }
}

function asking(
  exec: string,
  scenario: string,
  rate: number,
  times: Schedule,
  vus: { warmUp: number; measured: number },
): Record<string, ConstantArrivalRateScenario> {
  return {
    [warmUpOf(scenario)]: arrivals(exec, rate, 0, times.warmUpMs, vus.warmUp),
    [scenario]: arrivals(exec, rate, times.warmUpMs, times.measuredMs, vus.measured),
  }
}

export const warmUpOf = (scenario: string) => `${scenario}WarmUp`

function writeThresholds(askedIn: readonly string[]): Record<string, string[]> {
  return {
    ...counted('measured'),
    ...Object.fromEntries(
      askedIn.flatMap((scenario) =>
        Object.entries({ ...counted(scenario), [`checks{scenario:${scenario}}`]: ['rate>=0'], [`checks{scenario:${warmUpOf(scenario)}}`]: ['rate>=0'] }),
      ),
    ),
    'http_reqs{kind:write}': ['count>=0'],
    'http_req_failed{kind:write}': ['rate>=0'],
  }
}

export function logEdge(edge: 'before' | 'after', payload: string): void {
  console.log(`keymaker-edge ${edge} ${String(Date.now())} ${encoding.b64encode(payload)}`)
}

function valuesIn({ metrics }: Summary): Values {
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

type Values = (name: string) => Partial<Record<string, number>>

function requestsIn(values: Values, selector: string): Record<string, unknown> {
  return {
    latencyMs: values(`http_req_duration{${selector}}`),
    requests: values(`http_reqs{${selector}}`).count ?? 0,
    failedRequests: values(`http_req_failed{${selector}}`).passes ?? 0,
  }
}

function writesIn(values: Values): Record<string, unknown> {
  return {
    ...requestsIn(values, 'scenario:measured'),
    dropped: values('dropped_iterations{scenario:measured}').count ?? 0,
    succeededWholeRun: (values('http_reqs{kind:write}').count ?? 0) - (values('http_req_failed{kind:write}').passes ?? 0),
  }
}

function checksIn(values: Values, scenario: string, requests = ''): Record<string, unknown> {
  return {
    ...requestsIn(values, `scenario:${scenario}${requests}`),
    wrongAnswers: (values(`checks{scenario:${scenario}}`).fails ?? 0) + (values(`checks{scenario:${warmUpOf(scenario)}}`).fails ?? 0),
    dropped: values(`dropped_iterations{scenario:${scenario}}`).count ?? 0,
  }
}

export function summarizeWrites(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return { stdout: JSON.stringify({ writes: writesIn(values), reads: checksIn(values, 'reads') }) }
}

export function summarizeOrg(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return {
    stdout: JSON.stringify({
      writes: writesIn(values),
      reads: checksIn(values, 'reads'),
      fresh: { checks: checksIn(values, 'fresh', ',fresh:check'), writes: requestsIn(values, 'scenario:fresh,fresh:write') },
    }),
  }
}

export function summarizeChurn(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return { stdout: JSON.stringify({ writes: writesIn(values), allowed: checksIn(values, 'reads'), denied: checksIn(values, 'readsDenied') }) }
}

export const summarizeHot =
  (target: HotTarget) =>
  (summary: Summary): Record<string, string> => {
    const values = valuesIn(summary)
    const drain = (name: string) => ({ requests: values(`http_reqs{scenario:${name}}`).count ?? 0, drainMs: values(`burst_ms{scenario:${name}}`).max ?? 0 })
    return {
      stdout: JSON.stringify({
        latencyMs: values('http_req_duration{phase:measured}'),
        requests: values('http_reqs{phase:measured}').count ?? 0,
        failedRequests: values('http_req_failed{phase:measured}').passes ?? 0,
        wrongAnswers: values('checks').fails ?? 0,
        dropped: measuredHotScenarios(target).reduce((sum, name) => sum + (values(`dropped_iterations{scenario:${name}}`).count ?? 0), 0),
        warmUp: drain('warmUp'),
        bursts: target === 'document' ? hotBurstNames.map(drain) : [],
      }),
    }
  }
