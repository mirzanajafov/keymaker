import { setTimeout as sleep } from 'node:timers/promises'
import { type Outcome, rerunInAttempts, runDatabase, settleMs } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { type ClientResult, type EmptyTarget, measuredWindow, runEmpty } from './k6.ts'
import { adminUrl, type Lab, withCleanup } from './lab.ts'
import { type QuietRun, quietOfRun, refuseLowMemory, type Sampling } from './sampling.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'

export interface Floor {
  count: number
  p50Ms: number
  p99Ms: number
  p999Ms: number
}

export interface EmptyResult {
  target: EmptyTarget
  startedAt: string
  clock: ClockOffset
  valid: boolean
  client: ClientResult
  quiet: QuietRun
}

const selectOneCount = 2000
const selectOneScript = `const { Client } = require('pg')
const count = Number(process.argv[1])
;(async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  for (let n = 0; n < 200; n += 1) await client.query('SELECT 1')
  const times = []
  for (let n = 0; n < count; n += 1) {
    const started = process.hrtime.bigint()
    await client.query('SELECT 1')
    times.push(Number(process.hrtime.bigint() - started) / 1e6)
  }
  await client.end()
  process.stdout.write(JSON.stringify(times))
})()`

export function exactFloor(times: readonly number[]): Floor {
  const sorted = [...times].sort((first, second) => first - second)
  const at = (quantile: number) => sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)] ?? Number.NaN
  return { count: sorted.length, p50Ms: at(0.5), p99Ms: at(0.99), p999Ms: at(0.999) }
}

export function parseFloorTimes(text: string): number[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed) || !parsed.every((time) => typeof time === 'number')) throw new Error(`the SELECT 1 floor read back as ${text.slice(0, 200)}`)
  return parsed
}

export async function selectOneFloor(lab: Lab): Promise<Floor> {
  return exactFloor(parseFloorTimes(await lab.nodeInService(selectOneScript, [String(selectOneCount)])))
}

async function runEmptyFloor(
  lab: Lab,
  sampling: Sampling,
  target: EmptyTarget,
  rate: number,
  seconds: number,
  rawDir: string,
): Promise<{ result: EmptyResult }> {
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await withCleanup(
    async () => {
      if (target === 'nest') {
        await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
        await cloneWorld(adminUrl, templateName('direct'), runDatabase)
        await lab.serve(runDatabase, { checkCaches: true, groupIndex: true })
      } else {
        await lab.startBare()
      }
      await sleep(settleMs)
      refuseLowMemory(sampling)
      const offset = await lab.clockOffset(target === 'nest' ? 'keymaker' : 'bare')
      const run = await runEmpty(lab, target, rate, seconds, rawDir)
      return { measured: run, clock: offset, quiet: await quietOfRun(sampling, measuredWindow(run, offset)) }
    },
    async () => {
      if (target === 'fastify') {
        await lab.stopBare()
        return
      }
      await lab.stopService()
      await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${runDatabase} WITH (FORCE)`)
    },
  )
  const { client } = measured
  return { result: { target, startedAt, clock, valid: client.dropped === 0 && client.failedRequests === 0, client, quiet } }
}

export function emptyUntilQuiet(
  lab: Lab,
  sampling: Sampling,
  target: EmptyTarget,
  rate: number,
  seconds: number,
  rawDir: string,
): Promise<Outcome<{ result: EmptyResult }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runEmptyFloor(lab, sampling, target, rate, seconds, attemptDir))
}
