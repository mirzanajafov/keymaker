import { setTimeout as sleep } from 'node:timers/promises'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, measuredWindow } from './k6.ts'
import { adminUrl, type Lab, type Switches, withCleanup } from './lab.ts'
import { type QuietRun, quietOfRun, refuseLowMemory, type Sampling } from './sampling.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'

export type Server = { service: { world: string; switches: Switches } } | 'bare' | 'b-prototype'

export interface Measurement {
  before: { at: number }
  after: { at: number }
  startedAt: number
  endedAt: number
}

export const settleMs = 10_000
export const runDatabase = 'keymaker_run'
export const bPrototypeDatabase = 'keymaker_b'

export function notValidBecause({ dropped, failedRequests }: ClientResult, statsReadFailed: boolean): string | undefined {
  const reasons = [
    ...(dropped > 0 ? [`${String(dropped)} dropped iterations`] : []),
    ...(failedRequests > 0 ? [`${String(failedRequests)} failed requests`] : []),
    ...(statsReadFailed ? ['a stats read at an edge of the measured part failed'] : []),
  ]
  return reasons.length > 0 ? reasons.join(', ') : undefined
}

export const validRun = (client: ClientResult) => notValidBecause(client, false) === undefined

async function start(lab: Lab, server: Server): Promise<void> {
  if (server === 'bare') {
    await lab.startBare()
    return
  }
  if (server === 'b-prototype') {
    await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${bPrototypeDatabase} WITH (FORCE)`)
    await onAdmin(adminUrl, `CREATE DATABASE ${bPrototypeDatabase}`)
    await lab.startBPrototype(bPrototypeDatabase)
    return
  }
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
  await cloneWorld(adminUrl, templateName(server.service.world), runDatabase)
  await lab.serve(runDatabase, server.service.switches)
}

async function stop(lab: Lab, server: Server): Promise<void> {
  if (server === 'bare') {
    await lab.stopBare()
    return
  }
  if (server === 'b-prototype') {
    await lab.stopBPrototype()
    await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${bPrototypeDatabase} WITH (FORCE)`)
    return
  }
  await lab.stopService()
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
}

export async function measuredOn<M extends Measurement>(
  lab: Lab,
  sampling: Sampling,
  server: Server,
  measure: () => Promise<{ measured: M; clockReference: number | undefined }>,
): Promise<{ measured: M; clock: ClockOffset; quiet: QuietRun }> {
  return withCleanup(
    async () => {
      await start(lab, server)
      await sleep(settleMs)
      refuseLowMemory(sampling)
      const clock = await lab.clockOffset(server === 'bare' ? 'bare' : server === 'b-prototype' ? 'bprototype' : 'keymaker')
      const { measured, clockReference } = await measure()
      return { measured, clock, quiet: await quietOfRun(sampling, measuredWindow(measured, clock), clockReference) }
    },
    () => stop(lab, server),
  )
}
