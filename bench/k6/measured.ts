import encoding from 'k6/encoding'
import type { ConstantArrivalRateScenario, ConstantVUsScenario, Options, PerVUIterationsScenario, SharedIterationsScenario } from 'k6/options'
import { hotBurstNames, hotFolderDocuments, type HotTarget, hotTargetOf, type OrgAsking, type OrgMode, orgModeOf, settledAfterMs } from './keys.ts'
import { type Arrivals, type Burst, hotDocumentBursts, hotFolderScenarios, measuredVus, poolOf, type Schedule, type Window } from './schedules.ts'

interface Summary {
  metrics: Partial<Record<string, { values: Partial<Record<string, number>> }>>
}

const warmUpVus = 50
const writerVus = 10
const questionVuSeconds = { warmUp: 0.5, measured: 2 }
const freshWarmUpDrainMs = 100
const leastVus = 10
const summaryTrendStats = ['med', 'p(99)', 'p(99.9)', 'max']

export type Protocol = 'http' | 'grpc'

export const connectPhaseMs = 5000
const defaultGracefulStopMs = 30_000
const defaultMaxDurationMs = 600_000
const unitMs = new Map([
  ['ms', 1],
  ['s', 1000],
  ['m', 60_000],
])

type Scenario = ConstantArrivalRateScenario | SharedIterationsScenario | PerVUIterationsScenario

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

function msOf(duration: string | undefined, fallbackMs: number): number {
  if (duration === undefined) return fallbackMs
  const [, amount, unit = ''] = /^(\d+)(ms|s|m)$/.exec(duration) ?? []
  const perUnit = unitMs.get(unit)
  if (amount === undefined || perUnit === undefined) throw new Error(`"${duration}" isn't a k6 duration this runner writes`)
  return Number(amount) * perUnit
}

function windowOf(scenario: Scenario): Window {
  const startMs = msOf(scenario.startTime, 0)
  const arriving = scenario.executor === 'constant-arrival-rate'
  const runningMs = arriving ? msOf(scenario.duration, 0) : msOf(scenario.maxDuration, defaultMaxDurationMs)
  const vus = arriving ? (scenario.maxVUs ?? scenario.preAllocatedVUs) : (scenario.vus ?? 1)
  return { startMs, endMs: startMs + runningMs + msOf(scenario.gracefulStop, defaultGracefulStopMs), vus }
}

function connectedFirst(scenarios: Record<string, Scenario>): Record<string, Scenario> {
  const pool = poolOf(Object.values(scenarios).map(windowOf))
  const later = Object.entries(scenarios).map(([name, scenario]): [string, Scenario] => [
    name,
    { ...scenario, startTime: at(msOf(scenario.startTime, 0) + connectPhaseMs) },
  ])
  return {
    connect: {
      executor: 'per-vu-iterations',
      exec: 'connect',
      vus: pool,
      iterations: 1,
      startTime: at(0),
      maxDuration: at(connectPhaseMs),
      gracefulStop: at(0),
    },
    ...Object.fromEntries(later),
  }
}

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

function counted(protocol: Protocol, selector: string): Record<string, string[]> {
  return {
    [`${protocol}_req_duration{${selector}}`]: ['max>=0'],
    [`${protocol}_reqs{${selector}}`]: ['count>=0'],
    [`${protocol}_req_failed{${selector}}`]: ['rate>=0'],
  }
}

const droppedIn = (scenario: string) => ({ [`dropped_iterations{scenario:${scenario}}`]: ['count>=0'] })

const answeredIn = (scenario: string) => ({ [`checks{scenario:${scenario}}`]: ['rate>=0'], [`checks{scenario:${warmUpOf(scenario)}}`]: ['rate>=0'] })

export function measuredOptions(exec: string, protocol: Protocol): Options {
  const rate = countSetting('RATE')
  const times = schedule()
  return {
    scenarios: connectedFirst({
      warmUp: arrivals(exec, rate, 0, times.warmUpMs, warmUpVus),
      measured: arrivals(exec, rate, times.warmUpMs, times.measuredMs, measuredVus),
      ...edges(times),
    }),
    thresholds: { ...counted(protocol, 'scenario:measured'), ...droppedIn('measured') },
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
    thresholds: writeThresholds('http', asks ? ['reads'] : []),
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
    thresholds: writeThresholds('http', ['reads', 'readsDenied']),
    summaryTrendStats,
  }
}

const freshChecks = 'scenario:fresh,fresh:check'
const freshWrites = 'scenario:fresh,fresh:write'

export function orgOptions(org: OrgAsking, protocol: Protocol): Options {
  const times = schedule()
  const { rate, freshRate } = org
  const fresh = freshRate > 0
  const freshVus = questionVusFor(freshRate, 2)
  return {
    scenarios: connectedFirst({
      ...writeArrivals(countSetting('WRITES_RATE'), times),
      ...edges(times, countSetting('SETTLE_MS')),
      ...asking('ask', 'reads', rate - freshRate, times, { warmUp: warmUpVus, measured: measuredVus }),
      ...(fresh
        ? {
            [warmUpOf('fresh')]: { ...arrivals('askFresh', freshRate, 0, times.warmUpMs - freshWarmUpDrainMs, freshVus.warmUp), gracefulStop: '0s' },
            fresh: arrivals('askFresh', freshRate, times.warmUpMs, times.measuredMs, freshVus.measured),
          }
        : {}),
    }),
    thresholds: {
      ...writeThresholds(protocol, ['reads']),
      ...(fresh ? { ...counted(protocol, freshChecks), ...counted(protocol, freshWrites), ...droppedIn('fresh'), ...answeredIn('fresh') } : {}),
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

export function hotOptions(target: HotTarget, protocol: Protocol): Options {
  const times = schedule()
  const planned = target === 'document' ? hotDocumentBursts(times) : hotFolderScenarios(times, countSetting('RATE'))
  return {
    scenarios: connectedFirst({ ...Object.fromEntries(Object.entries(planned).map(([name, scheduled]) => [name, scenarioOf(scheduled)])), ...edges(times) }),
    thresholds: {
      ...counted(protocol, 'phase:measured'),
      ...Object.fromEntries(measuredHotScenarios(target).map((name) => [`dropped_iterations{scenario:${name}}`, ['count>=0']])),
      ...Object.fromEntries(
        drainedIn(target).flatMap((name) => [
          [`${protocol}_reqs{scenario:${name}}`, ['count>=0']],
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

function writeThresholds(protocol: Protocol, askedIn: readonly string[]): Record<string, string[]> {
  return {
    ...counted(protocol, 'scenario:measured'),
    ...droppedIn('measured'),
    ...Object.fromEntries(
      askedIn.flatMap((scenario) => Object.entries({ ...counted(protocol, `scenario:${scenario}`), ...droppedIn(scenario), ...answeredIn(scenario) })),
    ),
    [`${protocol}_reqs{kind:write}`]: ['count>=0'],
    [`${protocol}_req_failed{kind:write}`]: ['rate>=0'],
    'timed_out_writes{scenario:measured}': ['count>=0'],
  }
}

export function logEdge(edge: 'before' | 'after', payload: string): void {
  console.log(`keymaker-edge ${edge} ${String(Date.now())} ${encoding.b64encode(payload)}`)
}

function valuesIn({ metrics }: Summary): Values {
  return (name) => metrics[name]?.values ?? {}
}

export const summarize =
  (protocol: Protocol) =>
  (summary: Summary): Record<string, string> => {
    const values = valuesIn(summary)
    return {
      stdout: JSON.stringify({
        ...requestsIn(values, protocol, 'scenario:measured'),
        wrongAnswers: values('checks').fails ?? 0,
        dropped: droppedOf(values, 'measured'),
      }),
    }
  }

type Values = (name: string) => Partial<Record<string, number>>

function requestsIn(values: Values, protocol: Protocol, selector: string): Record<string, unknown> {
  return {
    latencyMs: values(`${protocol}_req_duration{${selector}}`),
    requests: values(`${protocol}_reqs{${selector}}`).count ?? 0,
    failedRequests: values(`${protocol}_req_failed{${selector}}`).passes ?? 0,
  }
}

const droppedOf = (values: Values, scenario: string) => values(`dropped_iterations{scenario:${scenario}}`).count ?? 0

const wrongAnswersIn = (values: Values, scenario: string) =>
  (values(`checks{scenario:${scenario}}`).fails ?? 0) + (values(`checks{scenario:${warmUpOf(scenario)}}`).fails ?? 0)

function writesIn(values: Values, protocol: Protocol): Record<string, unknown> {
  const timedOut = values('timed_out_writes{scenario:measured}').count ?? 0
  return {
    ...requestsIn(values, protocol, 'scenario:measured'),
    failedRequests: (values(`${protocol}_req_failed{scenario:measured}`).passes ?? 0) - timedOut,
    timedOut,
    dropped: droppedOf(values, 'measured'),
    succeededWholeRun: (values(`${protocol}_reqs{kind:write}`).count ?? 0) - (values(`${protocol}_req_failed{kind:write}`).passes ?? 0),
  }
}

function checksIn(values: Values, protocol: Protocol, scenario: string): Record<string, unknown> {
  return { ...requestsIn(values, protocol, `scenario:${scenario}`), wrongAnswers: wrongAnswersIn(values, scenario), dropped: droppedOf(values, scenario) }
}

export function summarizeWrites(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return { stdout: JSON.stringify({ writes: writesIn(values, 'http'), reads: checksIn(values, 'http', 'reads') }) }
}

export const summarizeOrg =
  (protocol: Protocol) =>
  (summary: Summary): Record<string, string> => {
    const values = valuesIn(summary)
    return {
      stdout: JSON.stringify({
        writes: writesIn(values, protocol),
        reads: checksIn(values, protocol, 'reads'),
        fresh: {
          checks: { ...requestsIn(values, protocol, freshChecks), wrongAnswers: wrongAnswersIn(values, 'fresh'), dropped: 0 },
          writes: { ...requestsIn(values, protocol, freshWrites), dropped: droppedOf(values, 'fresh') },
        },
      }),
    }
  }

export function summarizeChurn(summary: Summary): Record<string, string> {
  const values = valuesIn(summary)
  return {
    stdout: JSON.stringify({ writes: writesIn(values, 'http'), allowed: checksIn(values, 'http', 'reads'), denied: checksIn(values, 'http', 'readsDenied') }),
  }
}

export const summarizeHot =
  (target: HotTarget, protocol: Protocol) =>
  (summary: Summary): Record<string, string> => {
    const values = valuesIn(summary)
    const drain = (name: string) => ({
      requests: values(`${protocol}_reqs{scenario:${name}}`).count ?? 0,
      drainMs: values(`burst_ms{scenario:${name}}`).max ?? 0,
    })
    return {
      stdout: JSON.stringify({
        ...requestsIn(values, protocol, 'phase:measured'),
        wrongAnswers: values('checks').fails ?? 0,
        dropped: measuredHotScenarios(target).reduce((sum, name) => sum + droppedOf(values, name), 0),
        warmUp: drain('warmUp'),
        bursts: target === 'document' ? hotBurstNames.map(drain) : [],
      }),
    }
  }
