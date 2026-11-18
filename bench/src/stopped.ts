import { command, lines } from './docker.ts'
import { fieldsOf } from './json.ts'
import { powershell } from './windows.ts'

const ourProcesses =
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -eq 'typeperf.exe' -or $_.CommandLine -like '*docker-compose.lab.yml*') } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; command = $_.CommandLine } })"

export function parseLeftoverProcesses(text: string): string[] {
  if (text.trim() === '') throw new Error('the process list came back empty, so whether the lab stopped is unknown')
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new Error(`the process list read back as ${text}`)
  return parsed.map((entry: unknown) => {
    const { pid, command: line } = fieldsOf(entry)
    if (typeof pid !== 'number') throw new Error(`the process list read back as ${text}`)
    return `${String(pid)} ${typeof line === 'string' ? line : ''}`
  })
}

export async function refuseLeftovers(): Promise<void> {
  const containers = lines(await command('docker', ['ps', '-a', '--filter', 'label=com.docker.compose.project=keymaker-lab', '--format', '{{.Names}}']))
  const processes = parseLeftoverProcesses(await powershell(ourProcesses))
  if (containers.length > 0 || processes.length > 0) {
    throw new Error(
      [
        'the lab says it stopped, but these are still there:',
        ...containers.map((name) => `container ${name}`),
        ...processes.map((process) => `process ${process}`),
      ].join('\n- '),
    )
  }
}
