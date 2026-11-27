import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Config } from '@keymaker/service/config'
import { command, compose, lines, repository } from './docker.ts'
import { type ClockOffset, clockOffset } from './clock.ts'
import { onAdmin } from './templates.ts'

export type Switches = Pick<Config, 'checkCaches' | 'groupMode'> & Partial<Pick<Config, 'checkDedup' | 'quantumMs'>>

export interface CgroupReading {
  cpuUsec: number
  memoryBytes: number
}

export type LabService = 'postgres' | 'keymaker' | 'bare' | 'bprototype' | 'spicedb'

export interface Lab {
  commit: string
  serve(database: string, switches: Switches, poolSize?: number): Promise<void>
  stopService(): Promise<void>
  startBare(): Promise<void>
  stopBare(): Promise<void>
  startBPrototype(database: string, poolSize?: number): Promise<void>
  stopBPrototype(): Promise<void>
  migrateSpiceDb(database: string): Promise<void>
  startSpiceDb(database: string, settings?: SpiceDbSettings): Promise<void>
  stopSpiceDb(): Promise<void>
  cgroupOf(service: LabService | 'k6'): Promise<CgroupReading>
  clockOffset(service: 'keymaker' | 'bare' | 'bprototype' | 'spicedb'): Promise<ClockOffset>
  nodeInService(script: string, args: readonly string[]): Promise<string>
  k6(args: readonly string[]): Promise<string>
}

export const adminUrl = 'postgresql://keymaker:keymaker@127.0.0.1:5461/postgres'
export const serviceUrl = 'http://127.0.0.1:3161'
const bareUrl = 'http://127.0.0.1:3171'
export const bPrototypeUrl = 'http://127.0.0.1:3174'
const spiceDbGatewayUrl = 'http://127.0.0.1:3176'
export const serviceUrlInLab = 'http://keymaker:3160'
export const bareUrlInLab = 'http://bare:3170'
export const bPrototypeUrlInLab = 'http://bprototype:3172'
export const serviceToken = 'lab-only-service-token-not-a-secret'
export const spiceDbGrpcInLab = 'spicedb:50051'
export const spiceDbGatewayInLab = 'http://spicedb:8443'
export const spiceDbMetricsInLab = 'http://spicedb:9090/metrics'

const readyWithinMs = 300_000
const laidOutForCpus = 16
export const generatorCpus = 4
const onOff = (on: boolean) => (on ? 'on' : 'off')
const orDefault = (value: number | undefined) => (value === undefined ? '' : String(value))

const matchedReadConnections = 10

export type SpiceDbTransport = 'grpc' | 'http'

export interface SpiceDbArm {
  transport: SpiceDbTransport
  pools: 'matched' | 'shipped'
  dispatchCacheMaxCostBytes?: number
}

export interface SpiceDbSettings {
  quantumMs?: number
  dispatchCache: boolean
  dispatchCacheMaxCostBytes?: number
  readConnections?: number
}

export function spiceDbSettingsOf(arm: SpiceDbArm, quantumMs: number | undefined, dispatchCache: boolean): SpiceDbSettings {
  if (!dispatchCache && arm.dispatchCacheMaxCostBytes !== undefined) throw new Error('a cap on the dispatch cache only applies with the cache on')
  return {
    ...(quantumMs === undefined ? {} : { quantumMs }),
    dispatchCache,
    ...(arm.dispatchCacheMaxCostBytes === undefined ? {} : { dispatchCacheMaxCostBytes: arm.dispatchCacheMaxCostBytes }),
    ...(arm.pools === 'matched' ? { readConnections: matchedReadConnections } : {}),
  }
}

export function spiceDbEnvironment({ quantumMs, dispatchCache, dispatchCacheMaxCostBytes, readConnections }: SpiceDbSettings): Record<string, string> {
  return {
    QUANTUM: quantumMs === undefined ? '' : `${String(quantumMs)}ms`,
    DISPATCH_CACHE: String(dispatchCache),
    DISPATCH_CACHE_MAX_COST: orDefault(dispatchCacheMaxCostBytes),
    READ_CONNECTIONS: orDefault(readConnections),
  }
}

export async function withCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let result: T
  try {
    result = await work()
  } catch (error) {
    await cleanup().catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], 'the work failed, and cleaning up after it failed too')
    })
    throw error
  }
  await cleanup()
  return result
}

export function changesThatBlockTheLab(porcelain: readonly string[]): string[] {
  return porcelain.filter((line) => !line.startsWith('?? bench/results/'))
}

async function committedCode(): Promise<string> {
  const changes = changesThatBlockTheLab(lines(await command('git', ['status', '--porcelain'])))
  if (changes.length > 0) throw new Error(`the lab measures committed code only, and the working tree has changes:\n${changes.join('\n')}`)
  return (await command('git', ['rev-parse', 'HEAD'])).trim()
}

export async function refuseToShareTheLaptop(): Promise<void> {
  await refuseOtherLayout()
  const running = lines(await command('docker', ['ps', '--format', '{{.Names}}']))
  if (running.length > 0) throw new Error(`the lab runs alone, and these containers are running: ${running.join(', ')}`)
}

async function refuseOtherLayout(): Promise<void> {
  const cpus = Number(await command('docker', ['info', '--format', '{{.NCPU}}']))
  if (cpus !== laidOutForCpus) throw new Error(`the lab's cpusets are laid out for ${String(laidOutForCpus)} vCPUs, and Docker has ${String(cpus)}`)
}

async function exited(child: ChildProcess, what: string): Promise<void> {
  const closed: unknown[] = await once(child, 'close')
  if (closed[0] !== 0) throw new Error(`${what} exited with ${String(closed[0])}`)
}

async function buildImage(image: string, dockerfile: string, commit: string): Promise<void> {
  if ((await command('docker', ['images', '-q', image])).trim() !== '') return
  const archive = spawn('git', ['-c', 'core.autocrlf=false', 'archive', commit], { cwd: repository, stdio: ['ignore', 'pipe', 'inherit'] })
  const build = spawn('docker', ['build', '-q', '-t', image, '-f', dockerfile, '-'], { stdio: ['pipe', 'ignore', 'inherit'] })
  await Promise.all([pipeline(archive.stdout, build.stdin), exited(archive, 'git archive'), exited(build, `building ${image}`)])
}

async function waitFor(service: LabService, ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + readyWithinMs
  while (!(await ready())) {
    const state = (await compose(['ps', '--all', '--format', '{{.State}}', service])).trim()
    if (state !== 'running' || Date.now() > deadline) {
      const logs = await compose(['logs', '--no-color', '--tail', '40', service])
      const why = state === 'running' ? `wasn't ready within ${String(readyWithinMs / 1000)} s` : `is ${state === '' ? 'gone' : state}`
      throw new Error(`${service} ${why}, and its log ends with:\n${logs}`)
    }
    await sleep(250)
  }
}

export function parseCgroup(text: string): CgroupReading {
  const usage = /^usage_usec (\d+)$/m.exec(text)?.[1]
  const memory = lines(text).find((line) => /^\d+$/.test(line))
  if (usage === undefined || memory === undefined) throw new Error(`the cgroup files read back as:\n${text}`)
  return { cpuUsec: Number(usage), memoryBytes: Number(memory) }
}

async function postgresUp(): Promise<void> {
  await compose(['up', '-d', 'postgres'])
  await waitFor('postgres', () =>
    onAdmin(adminUrl, 'SELECT 1').then(
      () => true,
      () => false,
    ),
  )
}

async function labDown(): Promise<void> {
  await compose(['--profile', 'e0', '--profile', 'e6', '--profile', 'e7', '--profile', 'sampler', 'down'])
}

export async function withPostgres<T>(work: (commit: string) => Promise<T>): Promise<T> {
  const commit = await committedCode()
  await refuseToShareTheLaptop()
  return withCleanup(async () => {
    await postgresUp()
    return work(commit)
  }, labDown)
}

export async function withLab<T>(work: (lab: Lab) => Promise<T>, { bare = false, bPrototype = false } = {}): Promise<T> {
  const commit = await committedCode()
  await refuseToShareTheLaptop()
  await buildImage(`keymaker-lab-service:${commit}`, 'apps/keymaker/Dockerfile', commit)
  if (bare) await buildImage(`keymaker-lab-bare:${commit}`, 'bench/bare/Dockerfile', commit)
  if (bPrototype) await buildImage(`keymaker-lab-b-prototype:${commit}`, 'bench/b-prototype/Dockerfile', commit)
  const lab: Lab = {
    commit,
    serve: async (database, { checkCaches, groupMode, checkDedup, quantumMs }, poolSize) => {
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'keymaker'], {
        COMMIT: commit,
        DATABASE: database,
        SERVICE_TOKEN: serviceToken,
        CHECK_CACHES: onOff(checkCaches),
        CHECK_DEDUP: checkDedup === undefined ? '' : onOff(checkDedup),
        QUANTUM_MS: orDefault(quantumMs),
        GROUP_MODE: groupMode,
        DATABASE_POOL_SIZE: orDefault(poolSize),
      })
      await waitFor('keymaker', () =>
        fetch(`${serviceUrl}/health`).then(
          ({ ok }) => ok,
          () => false,
        ),
      )
    },
    stopService: async () => {
      await compose(['rm', '--stop', '--force', 'keymaker'])
    },
    startBare: async () => {
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'bare'], { COMMIT: commit, SERVICE_TOKEN: serviceToken })
      await waitFor('bare', () =>
        fetch(`${bareUrl}/empty`).then(
          ({ status }) => status === 401,
          () => false,
        ),
      )
    },
    stopBare: async () => {
      await compose(['rm', '--stop', '--force', 'bare'])
    },
    startBPrototype: async (database, poolSize) => {
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'bprototype'], {
        COMMIT: commit,
        DATABASE: database,
        SERVICE_TOKEN: serviceToken,
        DATABASE_POOL_SIZE: orDefault(poolSize),
      })
      await waitFor('bprototype', () =>
        fetch(`${bPrototypeUrl}/health`).then(
          ({ ok }) => ok,
          () => false,
        ),
      )
    },
    stopBPrototype: async () => {
      await compose(['rm', '--stop', '--force', 'bprototype'])
    },
    migrateSpiceDb: async (database) => {
      await compose(['run', '--rm', '--no-deps', '-T', 'spicedb', 'datastore', 'migrate', 'head'], { DATABASE: database })
    },
    startSpiceDb: async (database, settings) => {
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'spicedb'], {
        DATABASE: database,
        SERVICE_TOKEN: serviceToken,
        ...(settings === undefined ? {} : spiceDbEnvironment(settings)),
      })
      await waitFor('spicedb', () =>
        fetch(`${spiceDbGatewayUrl}/healthz`).then(
          ({ ok }) => ok,
          () => false,
        ),
      )
    },
    stopSpiceDb: async () => {
      await compose(['rm', '--stop', '--force', 'spicedb'])
    },
    cgroupOf: async (service) => parseCgroup(await compose(['exec', '-T', service, 'cat', '/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/memory.current'])),
    clockOffset: async (service) => {
      const sentAt = Date.now()
      const vmNow = Number(
        await (service === 'spicedb'
          ? compose([
              'exec',
              '-T',
              'postgres',
              'psql',
              '-U',
              'keymaker',
              '-d',
              'postgres',
              '-tAc',
              'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint',
            ])
          : compose(['exec', '-T', service, 'node', '-e', 'process.stdout.write(String(Date.now()))'])),
      )
      return clockOffset(sentAt, vmNow, Date.now())
    },
    nodeInService: (script, args) =>
      compose(['run', '--rm', '--no-deps', '-T', 'keymaker', 'node', '-e', script, ...args], {
        COMMIT: commit,
        DATABASE: 'postgres',
        SERVICE_TOKEN: serviceToken,
      }),
    k6: (args) => compose(['exec', '-T', 'k6', 'k6', ...args]),
  }
  return withCleanup(async () => {
    await postgresUp()
    await compose(['up', '-d', 'k6'])
    return work(lab)
  }, labDown)
}
