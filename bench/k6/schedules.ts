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

export interface Window {
  startMs: number
  endMs: number
  vus: number
}

export function poolOf(windows: readonly Window[]): number {
  const moments = windows.map(({ startMs }) => startMs)
  return Math.max(
    0,
    ...moments.map((moment) => windows.filter(({ startMs, endMs }) => startMs <= moment && moment < endMs).reduce((sum, { vus }) => sum + vus, 0)),
  )
}
