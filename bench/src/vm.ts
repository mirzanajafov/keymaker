import { spawn } from 'node:child_process'
import { command, composeFile, lines } from './docker.ts'
import { lineSampler, type Sampler } from './sampler.ts'

export interface VmReading {
  at: number
  uptimeSeconds: number
  busyTicks: number
  diskSectors: number
  labUsec: number
  labIoBytes: number
  cpuSome: number
  ioSome: number
  othersUsec: number
  othersUsecByCgroup: Record<string, number>
  labMemory: Record<string, number>
  labMemoryCounters: Record<string, MemoryCounters>
}

export type MemoryCounters = Partial<Record<MemoryCounter, number>>

const memoryCounters = ['anon', 'max', 'oom', 'oom_kill', 'pressure_full', 'limit', 'peak'] as const

type MemoryCounter = (typeof memoryCounters)[number]

export interface Neighbour {
  cgroup: string
  cores: number
}

export interface VmSample {
  at: number
  vmCores: number
  othersCores: number
  unattributedCores: number
  busiestOther: Neighbour | undefined
  othersVanished: boolean
  othersIoMBps: number
  cpuSome: number
  ioSome: number
  labMemory: Record<string, number>
  labMemoryCounters: Record<string, MemoryCounters>
}

const samplerName = 'keymaker-lab-sampler'
const lab = '/cg/keymaker-lab'
const userHz = 100
const sectorBytes = 512
const cgroupToken = /^(\/[^\s/=]+)=(\d+)$/
const memoryToken = /^([^\s/=:]+)=(\d+)$/
const memoryCounterToken = new RegExp(`^([^\\s/=:]+):(${memoryCounters.join('|')})=(\\d+)$`)

export function vmScript(intervalSeconds: number): string {
  return `while :; do
awk '{ printf "%s ", $1 }' /proc/uptime
awk '/^cpu / { printf "%.0f ", $2 + $3 + $4 + $7 + $8 + $9 }' /proc/stat
awk '$3 ~ /^sd[a-z]+$/ { total += $6 + $10 } END { printf "%.0f ", total }' /proc/diskstats
awk '/^usage_usec/ { printf "%s ", $2 }' ${lab}/cpu.stat
awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^[rw]bytes=/) { split($i, kv, "="); total += kv[2] } } END { printf "%.0f ", total }' ${lab}/io.stat
awk '/^some/ { split($2, kv, "="); printf "%s ", kv[2] }' /proc/pressure/cpu /proc/pressure/io
others=0; cgroups=""; for f in /cg/*/cpu.stat; do case "$f" in ${lab}/*) continue ;; esac; usec=$(awk '/^usage_usec/ { print $2 }' "$f"); [ -n "$usec" ] || continue; others=$((others + usec)); d=\${f%/cpu.stat}; cgroups="$cgroups /\${d##*/}=$usec"; done; printf "%s%s " "$others" "$cgroups"
for f in ${lab}/*/memory.current; do [ -e "$f" ] && printf "%s=%s " "$(basename "$(dirname "$f")")" "$(cat "$f")"; done
awk '{ n = split(FILENAME, path, "/"); container = path[n - 1]; file = path[n] }
file == "memory.stat" && $1 == "anon" { printf "%s:anon=%s ", container, $2 }
file == "memory.events" && ($1 == "max" || $1 == "oom" || $1 == "oom_kill") { printf "%s:%s=%s ", container, $1, $2 }
file == "memory.pressure" && $1 == "full" { split($5, kv, "="); printf "%s:pressure_full=%s ", container, kv[2] }
file == "memory.max" { printf "%s:limit=%s ", container, $1 }
file == "memory.peak" { printf "%s:peak=%s ", container, $1 }' ${lab}/*/memory.stat ${lab}/*/memory.events ${lab}/*/memory.pressure ${lab}/*/memory.max ${lab}/*/memory.peak 2> /dev/null
echo
sleep ${String(intervalSeconds)}
done`
}

export function parseVmReading(line: string, at: number): VmReading | undefined {
  const tokens = line.trim().split(/\s+/)
  const values = tokens.slice(0, 8).map(Number)
  if (values.length !== 8 || values.some(Number.isNaN)) return undefined
  const [uptimeSeconds = 0, busyTicks = 0, diskSectors = 0, labUsec = 0, labIoBytes = 0, cpuSome = 0, ioSome = 0, othersUsec = 0] = values
  const entries = (token: RegExp) =>
    Object.fromEntries(
      tokens.slice(8).flatMap((entry): [string, number][] => {
        const [, name, value] = token.exec(entry) ?? []
        return name === undefined || value === undefined ? [] : [[name, Number(value)]]
      }),
    )
  const othersUsecByCgroup = entries(cgroupToken)
  const labMemory = entries(memoryToken)
  const labMemoryCounters: Record<string, MemoryCounters> = {}
  for (const entry of tokens.slice(8)) {
    const [, container, counter, value] = memoryCounterToken.exec(entry) ?? []
    if (container !== undefined && counter !== undefined && value !== undefined)
      labMemoryCounters[container] = { ...labMemoryCounters[container], [counter]: Number(value) }
  }
  return { at, uptimeSeconds, busyTicks, diskSectors, labUsec, labIoBytes, cpuSome, ioSome, othersUsec, othersUsecByCgroup, labMemory, labMemoryCounters }
}

function othersBetween(previous: VmReading, next: VmReading, seconds: number): { cores: number; busiest: Neighbour | undefined; vanished: boolean } {
  const before = previous.othersUsecByCgroup
  const after = next.othersUsecByCgroup
  if (Object.keys(before).length === 0 && Object.keys(after).length === 0) {
    return { cores: (next.othersUsec - previous.othersUsec) / 1e6 / seconds, busiest: undefined, vanished: false }
  }
  const neighbours = Object.entries(after).map(([cgroup, usec]) => {
    const was = before[cgroup] ?? 0
    return { cgroup, cores: (usec < was ? usec : usec - was) / 1e6 / seconds }
  })
  const vanished = Object.entries(before).some(([cgroup, usec]) => {
    const now = after[cgroup]
    return now === undefined || now < usec
  })
  const [busiest] = neighbours.filter(({ cores }) => cores > 0).sort((a, b) => b.cores - a.cores)
  return { cores: neighbours.reduce((sum, { cores }) => sum + cores, 0), busiest, vanished }
}

export function vmSamples(readings: readonly VmReading[]): VmSample[] {
  return readings.slice(1).flatMap((next, index) => {
    const previous = readings[index]
    if (previous === undefined) return []
    const seconds = next.uptimeSeconds - previous.uptimeSeconds
    const vmCores = (next.busyTicks - previous.busyTicks) / userHz / seconds
    const labCores = (next.labUsec - previous.labUsec) / 1e6 / seconds
    const others = othersBetween(previous, next, seconds)
    const vmIoBytes = (next.diskSectors - previous.diskSectors) * sectorBytes
    const labIoBytes = next.labIoBytes - previous.labIoBytes
    return [
      {
        at: next.at,
        vmCores,
        othersCores: others.cores,
        unattributedCores: vmCores - labCores - others.cores,
        busiestOther: others.busiest,
        othersVanished: others.vanished,
        othersIoMBps: (vmIoBytes - labIoBytes) / 1e6 / seconds,
        cpuSome: next.cpuSome,
        ioSome: next.ioSome,
        labMemory: next.labMemory,
        labMemoryCounters: next.labMemoryCounters,
      },
    ]
  })
}

export function startVmSampler(intervalSeconds: number): Sampler<VmReading> {
  const docker = spawn(
    'docker',
    ['compose', '-f', composeFile, 'run', '--rm', '--no-deps', '-T', '--name', samplerName, 'sampler', 'sh', '-c', vmScript(intervalSeconds)],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  return lineSampler('VM', docker, parseVmReading, async () => {
    await command('docker', ['rm', '-f', samplerName])
    docker.kill()
  })
}

export async function labServices(): Promise<Record<string, string>> {
  const rows = lines(
    await command('docker', [
      'ps',
      '-a',
      '--no-trunc',
      '--filter',
      'label=com.docker.compose.project=keymaker-lab',
      '--format',
      '{{.ID}} {{.Label "com.docker.compose.service"}}',
    ]),
  )
  return Object.fromEntries(
    rows.map((row): [string, string] => {
      const [id = '', service = ''] = row.split(' ')
      return [id, service]
    }),
  )
}
