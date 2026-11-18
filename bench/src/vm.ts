import { spawn } from 'node:child_process'
import { command, composeFile, lines } from './docker.ts'
import { lineSampler, type Sampler } from './sampler.ts'

export interface VmReading {
  at: number
  uptimeSeconds: number
  othersUsec: number
  othersIoBytes: number
  cpuSome: number
  ioSome: number
  labMemory: Record<string, number>
}

export interface VmSample {
  at: number
  othersCores: number
  othersIoMBps: number
  cpuSome: number
  ioSome: number
  labMemory: Record<string, number>
}

const samplerName = 'keymaker-lab-sampler'
const lab = '/cg/keymaker-lab'
const outsideLab = (file: string) => `for f in /cg/*/${file}; do [ "$f" = ${lab}/${file} ] || cat "$f"; done`

export function vmScript(intervalSeconds: number): string {
  return `while :; do
awk '{ printf "%s ", $1 }' /proc/uptime
${outsideLab('cpu.stat')} | awk '/^usage_usec/ { total += $2 } END { printf "%.0f ", total }'
${outsideLab('io.stat')} | awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^[rw]bytes=/) { split($i, kv, "="); total += kv[2] } } END { printf "%.0f ", total }'
awk '/^some/ { split($2, kv, "="); printf "%s ", kv[2] }' /proc/pressure/cpu /proc/pressure/io
for f in ${lab}/*/memory.current; do [ -e "$f" ] && printf "%s=%s " "$(basename "$(dirname "$f")")" "$(cat "$f")"; done
echo
sleep ${String(intervalSeconds)}
done`
}

export function parseVmReading(line: string, at: number): VmReading | undefined {
  const tokens = line.trim().split(/\s+/)
  const values = tokens.slice(0, 5).map(Number)
  if (values.length !== 5 || values.some(Number.isNaN)) return undefined
  const [uptimeSeconds = 0, othersUsec = 0, othersIoBytes = 0, cpuSome = 0, ioSome = 0] = values
  const labMemory = Object.fromEntries(
    tokens.slice(5).map((entry) => {
      const [id = '', bytes = ''] = entry.split('=')
      return [id, Number(bytes)]
    }),
  )
  return { at, uptimeSeconds, othersUsec, othersIoBytes, cpuSome, ioSome, labMemory }
}

export function vmSamples(readings: readonly VmReading[]): VmSample[] {
  return readings.slice(1).flatMap((next, index) => {
    const previous = readings[index]
    if (previous === undefined) return []
    const seconds = next.uptimeSeconds - previous.uptimeSeconds
    return [
      {
        at: next.at,
        othersCores: (next.othersUsec - previous.othersUsec) / 1e6 / seconds,
        othersIoMBps: (next.othersIoBytes - previous.othersIoBytes) / 1e6 / seconds,
        cpuSome: next.cpuSome,
        ioSome: next.ioSome,
        labMemory: next.labMemory,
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
