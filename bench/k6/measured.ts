import encoding from 'k6/encoding'
import type { ConstantArrivalRateScenario, ConstantVUsScenario, Options, SharedIterationsScenario } from 'k6/options'
import { hotBurstNames, hotFolderDocuments, type HotTarget, hotTargetOf, type OrgAsking, type OrgMode, orgModeOf, settledAfterMs } from './keys.ts'
import { type Arrivals, type Burst, hotDocumentBursts, hotFolderScenarios, measuredVus, type Schedule } from './schedules.ts'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

const warmUpVus = 50
const writerVus = 10
const questionVuSeconds = { warmUp: 0.5, measured: 2 }
const freshWarmUpDrainMs = 100
const leastVus = 10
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

function edges({ warmUpMs, measuredMs }: Schedule, settledMs = settledAfterMs): Record<string, SharedIterationsScenario> {
  const edge = (exec: string, startMs: number): SharedIterationsScenario => ({
    executor: 'shared-iterations',
    exec,
    vus: 1,
    iterations: 1,
    startTime: at(startMs),
  })
  return { edgeBefore: edge('edgeBefore', warmUpMs), edgeAfter: edge('edgeAfter', warmUpMs + measuredMs + settledMs) }
}

function counted(selector: string): Record<string, string[]> {
  return {
    [`http_req_duration{${selector}}`]: ['max>=0'],
    [`http_reqs{${selector}}`]: ['count>=0'],
    [`http_req_failed{${selector}}`]: ['rate>=0'],
  }
}

const droppedIn = (scenario: string) => ({ [`dropped_iterations{scenario:${scenario}}`]: ['count>=0'] })

const answeredIn = (scenario: string) => ({ [`checks{scenario:${scenario}}`]: ['rate>=0'], [`checks{scenario:${warmUpOf(scenario)}}`]: ['rate>=0'] })

export function measuredOptions(exec: string): Options {
  const rate = countSetting('RATE')
  const times = schedule()
  return {
    scenarios: {
      warmUp: arrivals(exec, rate, 0, times.warmUpMs, warmUpVus),
      measured: arrivals(exec, rate, times.warmUpMs, times.measuredMs, measuredVus),
      ...edges(times),
    },
    thresholds: { ...counted('scenario:measured'), ...droppedIn('measured') },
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

const questionVusFor = (rate: number, requestsPerIteration = 1) => ({
  warmUp: Math.max(leastVus, Math.ceil(rate * requestsPerIteration * questionVuSeconds.warmUp)),
  measured: Math.max(leastVus, Math.ceil(rate * requestsPerIteration * questionVuSeconds.measured)),
})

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

const freshChecks = 'scenario:fresh,fresh:check'
const freshWrites = 'scenario:fresh,fresh:write'

export function orgOptions(org: OrgAsking): Options {
  const times = schedule()
  const { rate, freshRate } = org
  const fresh = freshRate > 0
  const freshVus = questionVusFor(freshRate, 2)
  return {
    scenarios: {
      ...writeArrivals(countSetting('WRITES_RATE'), times),
      ...edges(times, countSetting('SETTLE_MS')),
      ...asking('ask', 'reads', rate - freshRate, times, { warmUp: warmUpVus, measured: measuredVus }),
      ...(fresh
        ? {
            [warmUpOf('fresh')]: { ...arrivals('askFresh', freshRate, 0, times.warmUpMs - freshWarmUpDrainMs, freshVus.warmUp), gracefulStop: '0s' },
            fresh: arrivals('askFresh', freshRate, times.warmUpMs, times.measuredMs, freshVus.measured),
          }
        : {}),
    },
    thresholds: {
      ...writeThresholds(['reads']),
      ...(fresh ? { ...counted(freshChecks), ...counted(freshWrites), ...droppedIn('fresh'), ...answeredIn('fresh') } : {}),
    },
    summaryTrendStats,
  }
}

export function orgMode(): OrgMode {
  const mode = orgModeOf(setting('CONSISTENCY'))
  if (mode === undefined) throw new Error(`CONSISTENCY must be minimize_latency or fully_consistent, got "${setting('CONSISTENCY')}"`)
  return mode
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
    ...counted('scenario:measured'),
    ...droppedIn('measured'),
    ...Object.fromEntries(
      askedIn.flatMap((scenario) => Object.entries({ ...counted(`scenario:${scenario}`), ...droppedIn(scenario), ...answeredIn(scenario) })),
    ),
    'http_reqs{kind:write}': ['count>=0'],
    'http_req_failed{kind:write}': ['rate>=0'],
    'timed_out_writes{scenario:measured}': ['count>=0'],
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

const droppedOf = (values: Values, scenario: string) => values(`dropped_iterations{scenario:${scenario}}`).count ?? 0

const wrongAnswersIn = (values: Values, scenario: string) =>
  (values(`checks{scenario:${scenario}}`).fails ?? 0) + (values(`checks{scenario:${warmUpOf(scenario)}}`).fails ?? 0)

function writesIn(values: Values): Record<string, unknown> {
  const timedOut = values('timed_out_writes{scenario:measured}').count ?? 0
  return {
    ...requestsIn(values, 'scenario:measured'),
    failedRequests: (values('http_req_failed{scenario:measured}').passes ?? 0) - timedOut,
    timedOut,
    dropped: droppedOf(values, 'measured'),
    succeededWholeRun: (values('http_reqs{kind:write}').count ?? 0) - (values('http_req_failed{kind:write}').passes ?? 0),
  }
}

function checksIn(values: Values, scenario: string): Record<string, unknown> {
  return { ...requestsIn(values, `scenario:${scenario}`), wrongAnswers: wrongAnswersIn(values, scenario), dropped: droppedOf(values, scenario) }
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
      fresh: {
        checks: { ...requestsIn(values, freshChecks), wrongAnswers: wrongAnswersIn(values, 'fresh'), dropped: 0 },
        writes: { ...requestsIn(values, freshWrites), dropped: droppedOf(values, 'fresh') },
      },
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
