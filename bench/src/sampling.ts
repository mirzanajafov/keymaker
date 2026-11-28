import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withCleanup } from './lab.ts'
import {
  type ContainerMemory,
  noiseDuring,
  type OutsidePeak,
  quietDuring,
  quietLimits,
  type RunQuiet,
  sessionVerdict,
  type SessionVerdict,
  type Window,
} from './quiet.ts'
import type { Sampler } from './sampler.ts'
import { labServices, startVmSampler, type VmReading, vmSamples } from './vm.ts'
import { readWindowsState, startWindowsSampler, type WindowsSample, type WindowsState } from './windows.ts'

export interface Sampling {
  startedAt: number
  windows: Sampler<WindowsSample>
  vm: Sampler<VmReading>
}

export interface StartLook {
  at: string
  noise: string[]
  wait: string[]
}

export interface SessionStart {
  windows: Omit<WindowsState, 'busy'>
  notes: string[]
  waitedMs: number
  looks: number
}

export interface StartJudged {
  verdict: SessionVerdict
  windows: Omit<WindowsState, 'busy'>
}

export interface Waiting {
  now: () => number
  pause: (ms: number) => Promise<void>
  look: (since: number) => Promise<StartJudged>
  record: (looks: readonly StartLook[]) => Promise<void>
  say: (line: string) => void
}

export interface QuietRun extends Omit<RunQuiet, 'labMemoryPeak' | 'labContainerMemory' | 'outsidePeak'> {
  memoryPeakBytes: Record<string, number>
  generatorMemory: ContainerMemory | undefined
  noise: string[]
}

interface Sampled {
  windows: Sampler<{ at: number }>
  vm: Sampler<{ at: number }>
}

const sampleEverySeconds = 5
const settleMs = 30_000
const maintenanceRecheckMs = 60_000
const maintenanceWaitMs = 30 * 60_000
const noiseLookMs = 10_000
const noiseWaitMs = 3 * 60_000
const lateSampleWaitMs = 3 * sampleEverySeconds * 1000
const expectedHere = (process.env.BENCH_EXPECTED_PROCESSES ?? '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter((name) => name !== '')

export const shortestRunSeconds = (quietLimits.minSamples + 1) * sampleEverySeconds

function failed(sampling: Sampled): void {
  const failure = sampling.windows.failure() ?? sampling.vm.failure()
  if (failure !== undefined) throw failure
}

export async function withSampling<T>(work: (sampling: Sampling) => Promise<T>): Promise<T> {
  const sampling = { startedAt: Date.now(), windows: startWindowsSampler(sampleEverySeconds), vm: startVmSampler(sampleEverySeconds) }
  return withCleanup(
    () => work(sampling),
    async () => {
      await Promise.all([sampling.windows.stop(), sampling.vm.stop()])
    },
  )
}

export async function waitForQuiet({ now, pause, look, record, say }: Waiting): Promise<SessionStart> {
  const startedAt = now()
  const looks: StartLook[] = []
  let noisySince: number | undefined
  for (;;) {
    const lookedAt = now()
    const { verdict, windows } = await look(lookedAt)
    const { setup, noise, wait, notes } = verdict
    looks.push({ at: new Date(lookedAt).toISOString(), noise, wait })
    await record(looks)
    if (setup.length > 0) throw new Error(['the laptop is not set up for a session:', ...setup].join('\n- '))
    if (noise.length === 0 && wait.length === 0) return { windows, notes, waitedMs: lookedAt - startedAt, looks: looks.length }
    if (noise.length > 0) noisySince ??= lookedAt
    if (noisySince !== undefined && wait.length === 0 && lookedAt - noisySince >= noiseWaitMs) {
      throw new Error([`the laptop stayed too busy for a session for ${String(noiseWaitMs / 60_000)} minutes:`, ...noise].join('\n- '))
    }
    const busy = [...noise, ...wait]
    if (lookedAt - startedAt >= maintenanceWaitMs)
      throw new Error([`the laptop was still busy after ${String(maintenanceWaitMs / 60_000)} minutes:`, ...busy].join('\n- '))
    const pauseMs = noise.length > 0 ? noiseLookMs : maintenanceRecheckMs
    say(`waiting ${String(pauseMs / 1000)} s: ${busy.join(', ')}`)
    await pause(pauseMs)
  }
}

export async function judgedStart(sampling: Sampling, since: number, { busy, ...windows }: WindowsState, waitMs = lateSampleWaitMs): Promise<StartJudged> {
  await sampledPast(sampling, since, waitMs)
  failed(sampling)
  const latestWindows = sampling.windows.samples.at(-1)
  const latestVm = vmSamples(sampling.vm.samples).at(-1)
  if (latestWindows === undefined || latestVm === undefined)
    throw new Error(`the samplers had nothing from after ${new Date(since).toISOString()} to judge the start by`)
  return { verdict: sessionVerdict({ ...windows, busy }, latestWindows, latestVm, expectedHere), windows }
}

export async function waitUntilQuiet(sampling: Sampling, lookFile: string): Promise<SessionStart> {
  await sleep(Math.max(0, sampling.startedAt + settleMs - Date.now()))
  await mkdir(dirname(lookFile), { recursive: true })
  return waitForQuiet({
    now: () => Date.now(),
    pause: (ms) => sleep(ms),
    look: async (since) => judgedStart(sampling, since, await readWindowsState()),
    record: (looks) => writeFile(lookFile, `${JSON.stringify(looks, null, 2)}\n`),
    say: (line) => {
      console.info(line)
    },
  })
}

export function refuseLowMemory(sampling: Sampling): void {
  const available = sampling.windows.samples.map(({ availableMb }) => availableMb)
  const lowest = Math.min(...available)
  const latest = available.at(-1) ?? 0
  if (lowest < quietLimits.stepFreeMb)
    throw new Error(`free memory fell to ${(lowest / 1024).toFixed(1)} GB during the session, under ${String(quietLimits.stepFreeMb / 1024)} GB`)
  if (latest < quietLimits.sessionFreeMb)
    throw new Error(`${(latest / 1024).toFixed(1)} GB of memory is free before a run, under ${String(quietLimits.sessionFreeMb / 1024)} GB`)
}

export async function idleWindow(sampling: Sampling): Promise<QuietRun> {
  const startedAt = Date.now()
  await sleep(shortestRunSeconds * 1000)
  return (await quietOfRun(sampling, { startedAt, endedAt: Date.now() })).quiet
}

export async function sampledPast(sampling: Sampled, time: number, waitMs = lateSampleWaitMs): Promise<void> {
  const deadline = Date.now() + waitMs
  const past = (samples: readonly { at: number }[]) => samples.some(({ at }) => at >= time)
  while (!past(sampling.windows.samples) || !past(sampling.vm.samples)) {
    failed(sampling)
    if (Date.now() > deadline) throw new Error(`the samplers had nothing from after ${new Date(time).toISOString()} within ${String(waitMs / 1000)} s`)
    await sleep(250)
  }
}

export async function quietOfRun(
  sampling: Sampling,
  window: Window,
  referenceProcessorPerformance?: number,
): Promise<{ quiet: QuietRun; outsidePeak: OutsidePeak | undefined }> {
  await sampledPast(sampling, window.endedAt)
  const { labMemoryPeak, labContainerMemory, outsidePeak, ...quiet } = quietDuring(
    sampling.windows.samples,
    vmSamples(sampling.vm.samples),
    window,
    sampleEverySeconds * 1000,
  )
  const services = await labServices()
  const generator = Object.entries(labContainerMemory).find(([id]) => services[id] === 'k6')
  return {
    quiet: {
      ...quiet,
      memoryPeakBytes: Object.fromEntries(Object.entries(labMemoryPeak).map(([id, bytes]) => [services[id] ?? id, bytes])),
      generatorMemory: generator?.[1],
      noise: noiseDuring(quiet, referenceProcessorPerformance),
    },
    outsidePeak,
  }
}
