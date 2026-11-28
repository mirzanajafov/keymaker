import type { Neighbour, VmSample } from './vm.ts'
import type { BusyProcess, WindowsSample, WindowsState } from './windows.ts'

export const quietLimits = {
  windowsMeanPercent: 12,
  windowsMaxPercent: 30,
  othersMaxCores: 0.25,
  othersMaxIoMBps: 3,
  clockDrift: 0.1,
  clockBusyCores: 0.5,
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
  measuredMs: number
  windowsSamples: number
  vmSamples: number
  processorPerformanceMean: number
  outsideVmMeanPercent: number
  outsideVmMaxPercent: number
  othersCoresMean: number
  othersCoresMax: number
  othersVanishedSamples: number
  unattributedCoresMean: number
  unattributedCoresMax: number
  othersIoMBpsMax: number
  vmCoresMean: number
  vmmemCoresMean: number
  labMemoryPeak: Record<string, number>
  labContainerMemory: Record<string, ContainerMemory>
  outsidePeak: OutsidePeak | undefined
}

export interface ContainerMemory {
  limitBytes: number | undefined
  anonPeakBytes: number
  peakSinceStartBytes: number | undefined
  limitHits: number
  ooms: number
  oomKills: number
  fullStallUsec: number
}

function memoryDuring(baseline: VmSample | undefined, end: VmSample | undefined, inside: readonly VmSample[]): Record<string, ContainerMemory> {
  if (end === undefined) return {}
  return Object.fromEntries(
    Object.entries(end.labMemoryCounters).map(([container, now]) => {
      const was = baseline?.labMemoryCounters[container] ?? {}
      const grown = (counter: keyof typeof now) => (now[counter] ?? 0) - (was[counter] ?? 0)
      return [
        container,
        {
          limitBytes: now.limit,
          anonPeakBytes: Math.max(0, ...inside.map(({ labMemoryCounters }) => labMemoryCounters[container]?.anon ?? 0)),
          peakSinceStartBytes: now.peak,
          limitHits: grown('max'),
          ooms: grown('oom'),
          oomKills: grown('oom_kill'),
          fullStallUsec: grown('pressure_full'),
        },
      ]
    }),
  )
}

export interface OutsidePeak {
  at: string
  othersCores: number
  overLimit: boolean
  busiest: Neighbour | undefined
}

export interface SessionVerdict {
  setup: string[]
  noise: string[]
  wait: string[]
  notes: string[]
}

const expectedProcesses = /^(vmmemwsl|wsl|wslhost|wslrelay|wslservice|com\.docker\..*|docker desktop|windowsterminal|openconsole)$/
const maintenanceProcesses = /^(msmpeng|tiworker|trustedinstaller)$/
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const processName = (name: string) => name.toLowerCase().replace(/#\d+$/, '')

function byName(processes: readonly BusyProcess[]): BusyProcess[] {
  const totals = new Map<string, number>()
  for (const { name, percentOfMachine } of processes) totals.set(processName(name), (totals.get(processName(name)) ?? 0) + percentOfMachine)
  return [...totals].map(([name, percentOfMachine]) => ({ name, percentOfMachine }))
}

const outsideTooBusy = (cores: number) => cores >= quietLimits.othersMaxCores

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], { startedAt, endedAt }: Window, intervalMs: number): RunQuiet {
  const inside = <T extends { at: number }>(samples: readonly T[]) => samples.filter(({ at }) => at - intervalMs >= startedAt && at <= endedAt)
  const windowsInside = inside(windows)
  const vmInside = inside(vm)
  const labMemoryPeak: Record<string, number> = {}
  for (const { labMemory } of vmInside) for (const [id, bytes] of Object.entries(labMemory)) labMemoryPeak[id] = Math.max(labMemoryPeak[id] ?? 0, bytes)
  const [peak] = [...vmInside].sort((a, b) => b.othersCores - a.othersCores)
  return {
    measuredMs: endedAt - startedAt,
    windowsSamples: windowsInside.length,
    vmSamples: vmInside.length,
    processorPerformanceMean: mean(windowsInside.map(({ processorPerformance }) => processorPerformance)),
    outsideVmMeanPercent: mean(windowsInside.map(({ outsideVmPercent }) => outsideVmPercent)),
    outsideVmMaxPercent: Math.max(...windowsInside.map(({ outsideVmPercent }) => outsideVmPercent)),
    othersCoresMean: mean(vmInside.map(({ othersCores }) => othersCores)),
    othersCoresMax: Math.max(...vmInside.map(({ othersCores }) => othersCores)),
    othersVanishedSamples: vmInside.filter(({ othersVanished }) => othersVanished).length,
    unattributedCoresMean: mean(vmInside.map(({ unattributedCores }) => unattributedCores)),
    unattributedCoresMax: Math.max(...vmInside.map(({ unattributedCores }) => unattributedCores)),
    othersIoMBpsMax: Math.max(...vmInside.map(({ othersIoMBps }) => othersIoMBps)),
    vmCoresMean: mean(vmInside.map(({ vmCores }) => vmCores)),
    vmmemCoresMean: mean(windowsInside.map(({ vmCores }) => vmCores)),
    labMemoryPeak,
    labContainerMemory: memoryDuring(
      vm.findLast(({ at }) => at <= startedAt),
      vm.find(({ at }) => at >= endedAt),
      vmInside,
    ),
    outsidePeak:
      peak === undefined
        ? undefined
        : { at: new Date(peak.at).toISOString(), othersCores: peak.othersCores, overLimit: outsideTooBusy(peak.othersCores), busiest: peak.busiestOther },
  }
}

export function labBusyCores(serviceCpuMicros: number, windowMs: number, postgresCpuUsec: number, runMs: number): number {
  return serviceCpuMicros / 1000 / windowMs + postgresCpuUsec / 1000 / runMs
}

export function clockReference(cellClock: number | undefined, busyCores: number): number | undefined {
  return busyCores >= quietLimits.clockBusyCores ? cellClock : undefined
}

const holding = (checks: readonly (readonly [boolean, string])[]) => checks.flatMap(([broken, reason]) => (broken ? [reason] : []))

export function noiseDuring(quiet: Omit<RunQuiet, 'labMemoryPeak' | 'labContainerMemory' | 'outsidePeak'>, referenceProcessorPerformance?: number): string[] {
  const fewest = Math.min(quiet.windowsSamples, quiet.vmSamples)
  if (fewest < quietLimits.minSamples) return [`only ${String(fewest)} samples fell inside the run, and its means count from ${String(quietLimits.minSamples)}`]
  if (quiet.othersVanishedSamples > 0) return ['a cgroup outside the lab went away during the run, so the load outside the lab in its last interval is unknown']
  const drift = referenceProcessorPerformance === undefined ? 0 : Math.abs(quiet.processorPerformanceMean / referenceProcessorPerformance - 1)
  const noise: [boolean, string][] = [
    [quiet.outsideVmMeanPercent >= quietLimits.windowsMeanPercent, `Windows outside the VM averaged ${quiet.outsideVmMeanPercent.toFixed(1)}% of the machine`],
    [quiet.outsideVmMaxPercent >= quietLimits.windowsMaxPercent, `Windows outside the VM reached ${quiet.outsideVmMaxPercent.toFixed(1)}% of the machine`],
    [outsideTooBusy(quiet.othersCoresMax), `the VM outside the lab reached ${quiet.othersCoresMax.toFixed(2)} cores`],
    [quiet.othersIoMBpsMax >= quietLimits.othersMaxIoMBps, `the VM outside the lab reached ${quiet.othersIoMBpsMax.toFixed(1)} MB/s of IO`],
    [
      drift > quietLimits.clockDrift,
      `the clock averaged ${quiet.processorPerformanceMean.toFixed(0)}% of base against ${String(referenceProcessorPerformance)}% for the same cell in the first session that stood`,
    ],
  ]
  return holding(noise)
}

export function sessionVerdict(state: WindowsState, latestWindows: WindowsSample, latestVm: VmSample, expectedHere: readonly string[]): SessionVerdict {
  const busy = byName(state.busy).filter(({ percentOfMachine }) => percentOfMachine > quietLimits.busyProcessPercent)
  const named = (processes: readonly BusyProcess[]) => processes.map(({ name, percentOfMachine }) => `${name} at ${percentOfMachine.toFixed(1)}%`).join(', ')
  const maintenance = busy.filter(({ name }) => maintenanceProcesses.test(name))
  const unexpected = busy.filter(({ name }) => !expectedProcesses.test(name) && !expectedHere.includes(name) && !maintenanceProcesses.test(name))
  const setup: [boolean, string][] = [
    [!state.pluggedIn, 'the laptop is on battery'],
    [state.freeDiskCGb < quietLimits.freeDiskCGb, `C: has ${state.freeDiskCGb.toFixed(1)} GB free, under ${String(quietLimits.freeDiskCGb)} GB`],
  ]
  const noise: [boolean, string][] = [
    [unexpected.length > 0, `these Windows processes use more than ${String(quietLimits.busyProcessPercent)}% of the machine: ${named(unexpected)}`],
    [
      latestWindows.availableMb < quietLimits.sessionFreeMb,
      `${(latestWindows.availableMb / 1024).toFixed(1)} GB of memory is free, under ${String(quietLimits.sessionFreeMb / 1024)} GB`,
    ],
    [latestVm.cpuSome >= quietLimits.pressurePercent, `the VM's CPU pressure (some avg10) is ${String(latestVm.cpuSome)}%`],
    [latestVm.ioSome >= quietLimits.pressurePercent, `the VM's IO pressure (some avg10) is ${String(latestVm.ioSome)}%`],
  ]
  return {
    setup: holding(setup),
    noise: holding(noise),
    wait: maintenance.length > 0 ? [`Windows maintenance is running: ${named(maintenance)}`] : [],
    notes: state.browsers.length > 0 ? [`still running in the background: ${state.browsers.join(', ')}`] : [],
  }
}
