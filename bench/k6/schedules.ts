import { hotBurstNames, hotDocuments, hotFolderWarmUpBatches, hotLeadInMs, hotSubjects, hotWarmUpChecks } from './keys.ts'

export interface Schedule {
  warmUpMs: number
  measuredMs: number
}

export interface Burst {
  executor: 'burst'
  exec: string
  vus: number
  iterations: number
  startMs: number
  maxDurationMs: number
  gracefulStopMs: number
  env: Record<string, string>
  tags: Record<string, string>
}

export interface Arrivals {
  executor: 'arrivals'
  exec: string
  rate: number
  vus: number
  startMs: number
  durationMs: number
  tags: Record<string, string>
}

export const measuredVus = 200
const batchVus = 10
const warmingUp = { phase: 'warmUp' }
const measuring = { phase: 'measured' }

function burst(
  exec: string,
  startMs: number,
  maxDurationMs: number,
  iterations: number,
  vus: number,
  tags: Record<string, string>,
  env: Record<string, string> = {},
): Burst {
  return { executor: 'burst', exec, vus, iterations, startMs, maxDurationMs, gracefulStopMs: 0, env, tags }
}

export function hotDocumentBursts({ warmUpMs, measuredMs }: Schedule): Record<string, Burst> {
  const slotMs = (measuredMs - hotLeadInMs) / hotDocuments.length
  return {
    warmUp: burst('warmUpHotDocument', 0, warmUpMs, hotWarmUpChecks, measuredVus, warmingUp),
    ...Object.fromEntries(
      hotBurstNames.map((name, index) => [
        name,
        burst('askHotDocument', warmUpMs + hotLeadInMs + index * slotMs, slotMs, hotSubjects, measuredVus, measuring, { HOT_BURST: String(index) }),
      ]),
    ),
  }
}

export function hotFolderScenarios({ warmUpMs, measuredMs }: Schedule, rate: number): Record<string, Burst | Arrivals> {
  return {
    warmUp: burst('askHotFolder', 0, warmUpMs, hotFolderWarmUpBatches, hotFolderWarmUpBatches, warmingUp),
    measured: { executor: 'arrivals', exec: 'askHotFolder', rate, vus: batchVus, startMs: warmUpMs, durationMs: measuredMs, tags: measuring },
  }
}

const shortestConnectMs = 5000
const connectMsPerVu = 25
const defaultGracefulStopMs = 30_000
const defaultMaxDurationMs = 600_000
const unitMs = new Map([
  ['ms', 1],
  ['s', 1000],
  ['m', 60_000],
])

export const at = (ms: number) => `${String(ms)}ms`

interface Timed {
  startTime?: string
  duration?: string
  maxDuration?: string
  gracefulStop?: string
  vus?: number
  preAllocatedVUs?: number
  maxVUs?: number
}

interface Window {
  startMs: number
  endMs: number
  vus: number
}

interface Connect {
  executor: 'per-vu-iterations'
  exec: string
  vus: number
  iterations: number
  startTime: string
  maxDuration: string
  gracefulStop: string
}

function msOf(duration: string | undefined, fallbackMs: number): number {
  if (duration === undefined) return fallbackMs
  const [, amount, unit = ''] = /^(\d+)(ms|s|m)$/.exec(duration) ?? []
  const perUnit = unitMs.get(unit)
  if (amount === undefined || perUnit === undefined) throw new Error(`"${duration}" isn't a k6 duration this runner writes`)
  return Number(amount) * perUnit
}

export function windowOf({ startTime, duration, maxDuration, gracefulStop, vus, preAllocatedVUs, maxVUs }: Timed): Window {
  const startMs = msOf(startTime, 0)
  const runningMs = duration === undefined ? msOf(maxDuration, defaultMaxDurationMs) : msOf(duration, 0)
  return { startMs, endMs: startMs + runningMs + msOf(gracefulStop, defaultGracefulStopMs), vus: maxVUs ?? preAllocatedVUs ?? vus ?? 1 }
}

export function poolOf(windows: readonly Window[]): number {
  const moments = windows.map(({ startMs }) => startMs)
  return Math.max(
    0,
    ...moments.map((moment) => windows.filter(({ startMs, endMs }) => startMs <= moment && moment < endMs).reduce((sum, { vus }) => sum + vus, 0)),
  )
}

export function connectedFirst<S extends Timed>(scenarios: Record<string, S>): Record<string, S | Connect> {
  const pool = poolOf(Object.values(scenarios).map(windowOf))
  const connectMs = Math.max(shortestConnectMs, pool * connectMsPerVu)
  const later = Object.entries(scenarios).map(([name, scenario]): [string, S] => [
    name,
    { ...scenario, startTime: at(msOf(scenario.startTime, 0) + connectMs) },
  ])
  const connect: Connect = {
    executor: 'per-vu-iterations',
    exec: 'connect',
    vus: pool,
    iterations: 1,
    startTime: at(0),
    maxDuration: at(connectMs),
    gracefulStop: at(0),
  }
  return { connect, ...Object.fromEntries(later) }
}
