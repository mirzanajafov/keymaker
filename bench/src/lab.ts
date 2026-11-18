import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export interface Switches {
  checkCaches: boolean
  groupIndex: boolean
}

export interface CgroupReading {
  cpuUsec: number
  memoryBytes: number
  memoryPeakBytes: number
}

export type LabService = 'postgres' | 'keymaker'

export interface Lab {
  commit: string
  serve(database: string, switches: Switches): Promise<void>
  stopService(): Promise<void>
  cgroupOf(service: LabService): Promise<CgroupReading>
  k6(args: readonly string[]): Promise<string>
}

export const labLabel = 'keymaker-lab'
export const adminUrl = 'postgresql://keymaker:keymaker@127.0.0.1:5461/postgres'
export const serviceUrl = 'http://127.0.0.1:3161'
export const serviceUrlInLab = 'http://keymaker:3160'
export const serviceToken = 'lab-only-service-token-not-a-secret'
export const allOn: Switches = { checkCaches: true, groupIndex: true }

const run = promisify(execFile)
const repository = fileURLToPath(new URL('../..', import.meta.url))
const composeFile = fileURLToPath(new URL('../docker-compose.lab.yml', import.meta.url))
const serviceImage = (commit: string) => `keymaker-lab-service:${commit}`
const onOff = (on: boolean) => (on ? 'on' : 'off')

async function command(file: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await run(file, args, { cwd: repository, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

const compose = (args: readonly string[], env: Record<string, string> = {}) => command('docker', ['compose', '-f', composeFile, ...args], env)

async function committedCode(): Promise<string> {
  const changes = (await command('git', ['status', '--porcelain'])).trim()
  if (changes !== '') throw new Error(`the lab measures committed code only, and the working tree has changes:\n${changes}`)
  return (await command('git', ['rev-parse', 'HEAD'])).trim()
}

async function refuseOtherContainers(): Promise<void> {
  const names = async (args: readonly string[]) => (await command('docker', ['ps', ...args, '--format', '{{.Names}}'])).split('\n').filter(Boolean)
  const ours = new Set(await names(['--filter', `label=${labLabel}`]))
  const others = (await names([])).filter((name) => !ours.has(name))
  if (others.length > 0) throw new Error(`the lab runs alone, and these containers are running: ${others.join(', ')}`)
}

function exited(child: ChildProcess, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${what} exited with ${String(code)}`))
    })
  })
}

async function buildService(commit: string): Promise<void> {
  if ((await command('docker', ['images', '-q', serviceImage(commit)])).trim() !== '') return
  const archive = spawn('git', ['-c', 'core.autocrlf=false', 'archive', commit], { cwd: repository, stdio: ['ignore', 'pipe', 'inherit'] })
  const build = spawn('docker', ['build', '-q', '-t', serviceImage(commit), '-f', 'apps/keymaker/Dockerfile', '-'], { stdio: ['pipe', 'ignore', 'inherit'] })
  archive.stdout.pipe(build.stdin)
  await Promise.all([exited(archive, 'git archive'), exited(build, `building ${serviceImage(commit)}`)])
}

export function parseCgroup(text: string): CgroupReading {
  const usage = /^usage_usec (\d+)$/m.exec(text)?.[1]
  const [memoryBytes, memoryPeakBytes] = text.split('\n').filter((line) => /^\d+$/.test(line))
  if (usage === undefined || memoryBytes === undefined || memoryPeakBytes === undefined) throw new Error(`the cgroup files read back as:\n${text}`)
  return { cpuUsec: Number(usage), memoryBytes: Number(memoryBytes), memoryPeakBytes: Number(memoryPeakBytes) }
}

export async function withLab<T>(work: (lab: Lab) => Promise<T>): Promise<T> {
  const commit = await committedCode()
  await refuseOtherContainers()
  await buildService(commit)
  const lab: Lab = {
    commit,
    serve: async (database, { checkCaches, groupIndex }) => {
      await compose(['up', '-d', '--wait', '--force-recreate', '--no-deps', 'keymaker'], {
        COMMIT: commit,
        DATABASE: database,
        CHECK_CACHES: onOff(checkCaches),
        GROUP_INDEX: onOff(groupIndex),
      })
    },
    stopService: async () => {
      await compose(['rm', '--stop', '--force', 'keymaker'])
    },
    cgroupOf: async (service) =>
      parseCgroup(await compose(['exec', '-T', service, 'cat', '/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.peak'])),
    k6: (args) => compose(['exec', '-T', 'k6', 'k6', ...args]),
  }
  try {
    await compose(['up', '-d', '--wait', 'postgres', 'k6'])
    return await work(lab)
  } finally {
    await compose(['down'])
  }
}
