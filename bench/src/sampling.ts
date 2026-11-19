import { setTimeout as sleep } from 'node:timers/promises'
import { withCleanup } from './lab.ts'
import { noiseDuring, quietDuring, quietLimits, type RunQuiet, sessionVerdict, type Window } from './quiet.ts'
import type { Sampler } from './sampler.ts'
import { labServices, startVmSampler, type VmReading, vmSamples } from './vm.ts'
import { readWindowsState, startWindowsSampler, type WindowsSample, type WindowsState } from './windows.ts'

export interface Sampling {
  startedAt: number
  windows: Sampler<WindowsSample>
  vm: Sampler<VmReading>
}

export interface SessionStart {
  windows: Omit<WindowsState, 'busy'>
  notes: string[]
}

export interface QuietRun extends Omit<RunQuiet, 'labMemoryPeak'> {
  memoryPeakBytes: Record<string, number>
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

export async function waitUntilQuiet(sampling: Sampling): Promise<SessionStart> {
  const deadline = Date.now() + maintenanceWaitMs
  await sleep(Math.max(0, sampling.startedAt + settleMs - Date.now()))
  for (;;) {
    const { busy, ...windows } = await readWindowsState()
    failed(sampling)
    const latestWindows = sampling.windows.samples.at(-1)
    const latestVm = vmSamples(sampling.vm.samples).at(-1)
    if (latestWindows === undefined || latestVm === undefined) throw new Error(`the samplers read nothing in the first ${String(settleMs / 1000)} s`)
    const { refuse, wait, notes } = sessionVerdict({ ...windows, busy }, latestWindows, latestVm, expectedHere)
    if (refuse.length > 0) throw new Error(['the laptop is not quiet enough for a session:', ...refuse].join('\n- '))
    if (wait.length === 0) return { windows, notes }
    if (Date.now() > deadline) throw new Error(`still waiting after ${String(maintenanceWaitMs / 60_000)} minutes: ${wait.join(', ')}`)
    console.info(`waiting a minute: ${wait.join(', ')}`)
    await sleep(maintenanceRecheckMs)
  }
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
  return quietOfRun(sampling, { startedAt, endedAt: Date.now() })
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

export async function quietOfRun(sampling: Sampling, window: Window, referenceProcessorPerformance?: number): Promise<QuietRun> {
  await sampledPast(sampling, window.endedAt)
  const { labMemoryPeak, ...quiet } = quietDuring(sampling.windows.samples, vmSamples(sampling.vm.samples), window, sampleEverySeconds * 1000)
  const services = await labServices()
  return {
    ...quiet,
    memoryPeakBytes: Object.fromEntries(Object.entries(labMemoryPeak).map(([id, bytes]) => [services[id] ?? id, bytes])),
    noise: noiseDuring(quiet, referenceProcessorPerformance),
  }
}
