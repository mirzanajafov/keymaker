import { execFile, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { promisify } from 'node:util'
import { fieldsOf } from './json.ts'
import { lineSampler, type Sampler } from './sampler.ts'

export interface WindowsSample {
  at: number
  receivedAt: number
  processorPerformance: number
  outsideVmPercent: number
  vmCores: number
  availableMb: number
}

export interface BusyProcess {
  name: string
  percentOfMachine: number
}

export interface WindowsState {
  pluggedIn: boolean
  powerMode: string
  maxProcessorState: number
  maxProcessorStateClass1: number
  freeDiskCGb: number
  busy: BusyProcess[]
  browsers: string[]
}

const run = promisify(execFile)
const logicalProcessors = availableParallelism()
const counters = [
  String.raw`\Processor Information(_Total)\% Processor Performance`,
  String.raw`\Processor(_Total)\% Processor Time`,
  String.raw`\Process(vmmemWSL)\% Processor Time`,
  String.raw`\Memory\Available MBytes`,
]
const powerModes: Partial<Record<string, string>> = {
  'ded574b5-45a0-4f42-8737-46345c09c238': 'best performance',
  '00000000-0000-0000-0000-000000000000': 'balanced',
  '961cc777-2547-4f9d-8174-7d86181b8a7a': 'best power efficiency',
}
const processSampleSeconds = 10
const typeperfTime = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/
const typeperfNumber = /^\d+(\.\d+)?$/
const missingReadings = new Set(['', '-1'])
const missingLinesAllowed = 3

export async function powershell(script: string): Promise<string> {
  return (await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])).stdout
}

export function parseTypeperf(line: string, receivedAt: number, processors = logicalProcessors): WindowsSample | { missing: string[] } | undefined {
  const [time, ...readings] = [...line.matchAll(/"([^"]*)"/g)].map(([, value = '']) => value.trim())
  if (time === undefined || !/^\d/.test(time)) return undefined
  const parts = typeperfTime.exec(time)
  if (parts === null) throw new Error(`typeperf printed the time "${time}", not as MM/DD/YYYY HH:MM:SS.mmm`)
  if (readings.length !== counters.length) return undefined
  const missing = counters.filter((_, index) => missingReadings.has(readings[index] ?? ''))
  if (missing.length > 0) return { missing }
  const unreadable = readings.find((reading) => !typeperfNumber.test(reading))
  if (unreadable !== undefined) throw new Error(`typeperf printed "${unreadable}", not a number with a point for decimals`)
  const [month = 1, day = 1, year = 0, hour = 0, minute = 0, second = 0, millisecond = 0] = parts.slice(1).map(Number)
  const [processorPerformance = 0, total = 0, vm = 0, availableMb = 0] = readings.map(Number)
  return {
    at: new Date(year, month - 1, day, hour, minute, second, millisecond).getTime(),
    receivedAt,
    processorPerformance,
    outsideVmPercent: total - vm / processors,
    vmCores: vm / 100,
    availableMb,
  }
}

export function typeperfReader(processors = logicalProcessors): (line: string, receivedAt: number) => WindowsSample | undefined {
  let missingInARow = 0
  return (line, receivedAt) => {
    const reading = parseTypeperf(line, receivedAt, processors)
    if (reading === undefined || !('missing' in reading)) {
      if (reading !== undefined) missingInARow = 0
      return reading
    }
    missingInARow += 1
    if (missingInARow >= missingLinesAllowed)
      throw new Error(`typeperf read nothing for ${reading.missing.join(', ')} in ${String(missingInARow)} lines in a row`)
    return undefined
  }
}

export function startWindowsSampler(intervalSeconds: number): Sampler<WindowsSample> {
  const typeperf = spawn('typeperf', [...counters, '-si', String(intervalSeconds)], { stdio: ['ignore', 'pipe', 'ignore'] })
  return lineSampler('Windows', typeperf, typeperfReader(), () => {
    typeperf.kill()
    return Promise.resolve()
  })
}

export function parseProcessorLimit(text: string, setting: string): number {
  const value = /Current AC Power Setting Index: 0x([0-9a-f]+)/i.exec(text)?.[1]
  if (value === undefined) throw new Error(`powercfg printed no AC value for ${setting}:\n${text}`)
  return Number.parseInt(value, 16)
}

async function processorLimit(setting: string): Promise<number> {
  return parseProcessorLimit((await run('powercfg', ['/qh', 'SCHEME_CURRENT', 'SUB_PROCESSOR', setting])).stdout, setting)
}

export function parseBusyProcesses(text: string, processors = logicalProcessors): BusyProcess[] {
  const parsed: unknown = JSON.parse(text.trim() || '[]')
  if (!Array.isArray(parsed)) throw new Error(`the Windows process sample read back as ${text}`)
  return parsed.map((entry: unknown) => {
    const { name, cpu } = fieldsOf(entry)
    if (typeof name !== 'string' || typeof cpu !== 'number') throw new Error(`the Windows process sample read back as ${text}`)
    return { name, percentOfMachine: cpu / processors }
  })
}

async function busyProcesses(): Promise<BusyProcess[]> {
  const script = [
    `$samples = (Get-Counter '\\Process(*)\\% Processor Time' -SampleInterval ${String(processSampleSeconds)} -MaxSamples 1).CounterSamples`,
    "ConvertTo-Json -Compress -InputObject @($samples | Where-Object { $_.InstanceName -notin @('_total', 'idle') -and $_.CookedValue -gt 0 } | ForEach-Object { [pscustomobject]@{ name = $_.InstanceName; cpu = $_.CookedValue } })",
  ].join('; ')
  return parseBusyProcesses(await powershell(script))
}

export async function readWindowsState(): Promise<WindowsState> {
  const script =
    "[pscustomobject]@{ pluggedIn = (Get-CimInstance -Namespace root\\wmi -ClassName BatteryStatus).PowerOnline; overlay = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes').ActiveOverlayAcPowerScheme; freeC = (Get-PSDrive C).Free; browsers = @(Get-Process -Name msedge, chrome -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name -Unique) } | ConvertTo-Json -Compress"
  const [text, maxProcessorState, maxProcessorStateClass1, busy] = await Promise.all([
    powershell(script),
    processorLimit('PROCTHROTTLEMAX'),
    processorLimit('PROCTHROTTLEMAX1'),
    busyProcesses(),
  ])
  const parsed: unknown = JSON.parse(text)
  const { pluggedIn, overlay, freeC, browsers } = fieldsOf(parsed)
  if (typeof pluggedIn !== 'boolean' || typeof overlay !== 'string' || typeof freeC !== 'number' || !Array.isArray(browsers)) {
    throw new Error(`the Windows state read back as ${text}`)
  }
  return {
    pluggedIn,
    powerMode: powerModes[overlay] ?? overlay,
    maxProcessorState,
    maxProcessorStateClass1,
    freeDiskCGb: freeC / 2 ** 30,
    busy,
    browsers: browsers.map(String),
  }
}
