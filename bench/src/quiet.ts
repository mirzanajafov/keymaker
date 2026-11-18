import type { VmSample } from './vm.ts'
import type { BusyProcess, WindowsSample, WindowsState } from './windows.ts'

export const quietLimits = {
  windowsMeanPercent: 12,
  windowsMaxPercent: 30,
  othersMeanCores: 1,
  othersMaxCores: 3,
  othersMaxIoMBps: 3,
  clockDrift: 0.1,
  minSamples: 12,
  pressurePercent: 5,
  busyProcessPercent: 1,
  sessionFreeMb: 6.5 * 1024,
  stepFreeMb: 3.5 * 1024,
  freeDiskCGb: 10,
}

export interface Window {
  startedAt: number
  endedAt: number
}

export interface RunQuiet {
  windowsSamples: number
  vmSamples: number
  processorPerformanceMean: number
  outsideVmMeanPercent: number
  outsideVmMaxPercent: number
  othersCoresMean: number
  othersCoresMax: number
  othersIoMBpsMax: number
  labMemoryPeak: Record<string, number>
}

export interface SessionVerdict {
  refuse: string[]
  wait: string[]
  notes: string[]
}

const expectedProcesses = /^(vmmemwsl|vmmem|wsl|wslhost|wslrelay|wslservice|com\.docker\..*|docker desktop|windowsterminal|openconsole)$/
const maintenanceProcesses = /^(msmpeng|tiworker|trustedinstaller)$/
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const processName = (name: string) => name.toLowerCase().replace(/#\d+$/, '')

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], { startedAt, endedAt }: Window): RunQuiet {
  const inside = <T extends { at: number }>(samples: readonly T[]) => samples.filter(({ at }) => at >= startedAt && at <= endedAt)
  const windowsInside = inside(windows)
  const vmInside = inside(vm)
  const labMemoryPeak: Record<string, number> = {}
  for (const { labMemory } of vmInside) for (const [id, bytes] of Object.entries(labMemory)) labMemoryPeak[id] = Math.max(labMemoryPeak[id] ?? 0, bytes)
  return {
    windowsSamples: windowsInside.length,
    vmSamples: vmInside.length,
    processorPerformanceMean: mean(windowsInside.map(({ processorPerformance }) => processorPerformance)),
    outsideVmMeanPercent: mean(windowsInside.map(({ outsideVmPercent }) => outsideVmPercent)),
    outsideVmMaxPercent: Math.max(...windowsInside.map(({ outsideVmPercent }) => outsideVmPercent)),
    othersCoresMean: mean(vmInside.map(({ othersCores }) => othersCores)),
    othersCoresMax: Math.max(...vmInside.map(({ othersCores }) => othersCores)),
    othersIoMBpsMax: Math.max(...vmInside.map(({ othersIoMBps }) => othersIoMBps)),
    labMemoryPeak,
  }
}

export function noiseDuring(quiet: RunQuiet, referenceProcessorPerformance?: number): string[] {
  const fewest = Math.min(quiet.windowsSamples, quiet.vmSamples)
  if (fewest < quietLimits.minSamples) return [`only ${String(fewest)} samples fell inside the run, and its means count from ${String(quietLimits.minSamples)}`]
  const drift = referenceProcessorPerformance === undefined ? 0 : Math.abs(quiet.processorPerformanceMean / referenceProcessorPerformance - 1)
  const noise: [boolean, string][] = [
    [quiet.outsideVmMeanPercent >= quietLimits.windowsMeanPercent, `Windows outside the VM averaged ${quiet.outsideVmMeanPercent.toFixed(1)}% of the machine`],
    [quiet.outsideVmMaxPercent >= quietLimits.windowsMaxPercent, `Windows outside the VM reached ${quiet.outsideVmMaxPercent.toFixed(1)}% of the machine`],
    [quiet.othersCoresMean >= quietLimits.othersMeanCores, `the VM outside the lab averaged ${quiet.othersCoresMean.toFixed(2)} cores`],
    [quiet.othersCoresMax >= quietLimits.othersMaxCores, `the VM outside the lab reached ${quiet.othersCoresMax.toFixed(2)} cores`],
    [quiet.othersIoMBpsMax >= quietLimits.othersMaxIoMBps, `the VM outside the lab reached ${quiet.othersIoMBpsMax.toFixed(1)} MB/s of IO`],
    [
      drift > quietLimits.clockDrift,
      `the clock averaged ${quiet.processorPerformanceMean.toFixed(0)}% of base against ${String(referenceProcessorPerformance)}% at the session's start`,
    ],
  ]
  return noise.flatMap(([broken, reason]) => (broken ? [reason] : []))
}

export function sessionVerdict(state: WindowsState, latestWindows: WindowsSample, latestVm: VmSample): SessionVerdict {
  const busy = state.busy.filter(({ percentOfMachine }) => percentOfMachine > quietLimits.busyProcessPercent)
  const named = (processes: readonly BusyProcess[]) => processes.map(({ name, percentOfMachine }) => `${name} at ${percentOfMachine.toFixed(1)}%`).join(', ')
  const maintenance = busy.filter(({ name }) => maintenanceProcesses.test(processName(name)))
  const unexpected = busy.filter(({ name }) => !expectedProcesses.test(processName(name)) && !maintenanceProcesses.test(processName(name)))
  const refusals: [boolean, string][] = [
    [!state.pluggedIn, 'the laptop is on battery'],
    [unexpected.length > 0, `these Windows processes use more than ${String(quietLimits.busyProcessPercent)}% of the machine: ${named(unexpected)}`],
    [
      latestWindows.availableMb < quietLimits.sessionFreeMb,
      `${(latestWindows.availableMb / 1024).toFixed(1)} GB of memory is free, under ${String(quietLimits.sessionFreeMb / 1024)} GB`,
    ],
    [latestVm.cpuSome >= quietLimits.pressurePercent, `the VM's CPU pressure (some avg10) is ${String(latestVm.cpuSome)}%`],
    [latestVm.ioSome >= quietLimits.pressurePercent, `the VM's IO pressure (some avg10) is ${String(latestVm.ioSome)}%`],
    [state.freeDiskCGb < quietLimits.freeDiskCGb, `C: has ${state.freeDiskCGb.toFixed(1)} GB free, under ${String(quietLimits.freeDiskCGb)} GB`],
  ]
  return {
    refuse: refusals.flatMap(([broken, reason]) => (broken ? [reason] : [])),
    wait: maintenance.length > 0 ? [`Windows maintenance is running: ${named(maintenance)}`] : [],
    notes: state.browsers.length > 0 ? [`still running in the background: ${state.browsers.join(', ')}`] : [],
  }
}
