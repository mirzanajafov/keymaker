import { writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, measuredWindow, type WriteClient } from './k6.ts'
import { adminUrl, type Lab, type Serving, type SpiceDbSettings, spiceDbEnvironment, type Switches, withCleanup } from './lab.ts'
import { rawPath } from './paths.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import { type QuietRun, quietOfRun, refuseLowMemory, type Sampling } from './sampling.ts'
import { bPrototypeTemplateName, cloneWorld, onAdmin, spiceDbTemplateName, templateName } from './templates.ts'

export type Server =
  | { service: { world: string; switches: Switches; poolSize?: number } }
  | 'bare'
  | { bprototype: { world: string; poolSize: number } }
  | { spicedb: { world: string; settings: SpiceDbSettings } }

export interface Measurement {
  before: { at: number }
  after: { at: number }
  startedAt: number
  endedAt: number
  warmUpMs: number
}

export interface Accounting {
  postgresCpuUsec: number
  postgresMemoryBytes: number
  serverMemoryBytes: number
  generatorCores: number
  busyCores: number | undefined
  reference: number | undefined
}

export const settleMs = 10_000
const runDatabase = 'keymaker_run'
const bPrototypeDatabase = 'keymaker_b'
const spiceDbDatabase = 'keymaker_spicedb_run'

export function joinedReasons(reasons: readonly (string | undefined)[]): string | undefined {
  const given = reasons.filter((reason) => reason !== undefined)
  return given.length > 0 ? given.join(', ') : undefined
}

export function notValidBecause({ dropped, failedRequests }: ClientResult, statsReadFailed: boolean): string | undefined {
  return joinedReasons([
    dropped > 0 ? `${String(dropped)} dropped iterations` : undefined,
    failedRequests > 0 ? `${String(failedRequests)} failed requests` : undefined,
    statsReadFailed ? 'a stats read at an edge of the measured part failed' : undefined,
  ])
}

export function writesNotValidBecause({ failedRequests, dropped }: Pick<WriteClient['writes'], 'failedRequests' | 'dropped'>): string | undefined {
  return joinedReasons([
    failedRequests > 0 ? `${String(failedRequests)} failed writes` : undefined,
    dropped > 0 ? `${String(dropped)} dropped writes` : undefined,
  ])
}

export const validRun = (client: ClientResult) => notValidBecause(client, false) === undefined

const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(0)
const allowedStallShare = 0.001

export function generatorNotValidBecause({ generatorMemory, measuredMs }: Pick<QuietRun, 'generatorMemory' | 'measuredMs'>): string | undefined {
  if (generatorMemory === undefined) return "the load generator's memory wasn't read during the measured part"
  const { ooms, oomKills, fullStallUsec, anonPeakBytes, limitBytes } = generatorMemory
  const stallMs = fullStallUsec / 1000
  const allowedStallMs = allowedStallShare * measuredMs
  if (ooms === 0 && oomKills === 0 && stallMs <= allowedStallMs) return undefined
  const limit = limitBytes === undefined ? 'no' : `a ${mib(limitBytes)} MiB`
  return `the load generator ran short of memory (${String(ooms)} OOMs, ${String(oomKills)} OOM kills, ${stallMs.toFixed(1)} ms with every task stalled against ${allowedStallMs.toFixed(1)} ms allowed, ${mib(anonPeakBytes)} MiB anonymous under ${limit} limit)`
}

export function databaseOf(server: Exclude<Server, 'bare'>): string {
  if ('bprototype' in server) return bPrototypeDatabase
  return 'spicedb' in server ? spiceDbDatabase : runDatabase
}

export function servedBy(server: Server): Serving {
  if (server === 'bare') return 'bare'
  if ('bprototype' in server) return 'bprototype'
  return 'spicedb' in server ? 'spicedb' : 'keymaker'
}

async function start(lab: Lab, server: Server): Promise<void> {
  if (server === 'bare') {
    await lab.startBare()
    return
  }
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${databaseOf(server)} WITH (FORCE)`)
  if ('bprototype' in server) {
    await cloneWorld(adminUrl, bPrototypeTemplateName(server.bprototype.world), bPrototypeDatabase)
    await lab.startBPrototype(bPrototypeDatabase, server.bprototype.poolSize)
    return
  }
  if ('spicedb' in server) {
    await cloneWorld(adminUrl, spiceDbTemplateName(server.spicedb.world), spiceDbDatabase)
    await lab.startSpiceDb(spiceDbDatabase, spiceDbEnvironment(server.spicedb.settings))
    return
  }
  await cloneWorld(adminUrl, templateName(server.service.world), runDatabase)
  await lab.serve(runDatabase, server.service.switches, server.service.poolSize)
}

async function stop(lab: Lab, server: Server): Promise<void> {
  if (server === 'bare') {
    await lab.stopBare()
    return
  }
  if ('bprototype' in server) await lab.stopBPrototype()
  else if ('spicedb' in server) await lab.stopSpiceDb()
  else await lab.stopService()
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${databaseOf(server)} WITH (FORCE)`)
}

export async function accounted<R extends Measurement & { serverCpuMicros: number | undefined }>(
  lab: Lab,
  server: Server,
  run: () => Promise<R>,
  cellClock: number | undefined,
): Promise<{ measured: R & Accounting; clockReference: number | undefined }> {
  const [postgresBefore, generatorBefore] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6')])
  const measured = await run()
  const [postgresAfter, serverAfter, generatorAfter] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf(servedBy(server)), lab.cgroupOf('k6')])
  const runMs = measured.endedAt - measured.startedAt
  const postgresCpuUsec = postgresAfter.cpuUsec - postgresBefore.cpuUsec
  const { serverCpuMicros } = measured
  const busyCores = serverCpuMicros === undefined ? undefined : labBusyCores(serverCpuMicros, measured.after.at - measured.before.at, postgresCpuUsec, runMs)
  const reference = busyCores === undefined ? undefined : clockReference(cellClock, busyCores)
  return {
    measured: {
      ...measured,
      postgresCpuUsec,
      postgresMemoryBytes: postgresAfter.memoryBytes,
      serverMemoryBytes: serverAfter.memoryBytes,
      generatorCores: (generatorAfter.cpuUsec - generatorBefore.cpuUsec) / 1000 / runMs,
      busyCores,
      reference,
    },
    clockReference: reference,
  }
}

export async function measuredOn<M extends Measurement>(
  lab: Lab,
  sampling: Sampling,
  server: Server,
  rawDir: string,
  measure: () => Promise<{ measured: M; clockReference: number | undefined }>,
): Promise<{ measured: M; clock: ClockOffset; quiet: QuietRun }> {
  return onServer(lab, server, async () => {
    await sleep(settleMs)
    refuseLowMemory(sampling)
    const clock = await lab.clockOffset(servedBy(server))
    const { measured, clockReference } = await measure()
    const { quiet, outsidePeak } = await quietOfRun(sampling, measuredWindow(measured, clock), clockReference)
    if (outsidePeak !== undefined) await writeFile(`${rawPath(rawDir)}outside-peak.json`, `${JSON.stringify(outsidePeak, null, 2)}\n`)
    return { measured, clock, quiet }
  })
}

export function onServer<T>(lab: Lab, server: Server, work: () => Promise<T>): Promise<T> {
  return withCleanup(
    async () => {
      await start(lab, server)
      return work()
    },
    () => stop(lab, server),
  )
}
