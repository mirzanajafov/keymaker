import { type Outcome, rerunInAttempts } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { fieldsOf } from './json.ts'
import { type ClientResult, type EmptyTarget, runEmpty } from './k6.ts'
import type { Lab } from './lab.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { measuredOn, type Server, validRun } from './stage.ts'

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
  cpuSeconds: number
  cpuPerRequestMs: number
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

export function cpuMicrosIn(payload: string): number {
  const parsed: unknown = JSON.parse(payload)
  const { cpuMicros } = fieldsOf(parsed)
  if (typeof cpuMicros !== 'number') throw new Error(`the serving process's CPU read back as ${payload.slice(0, 200)}`)
  return cpuMicros
}

async function runEmptyFloor(
  lab: Lab,
  sampling: Sampling,
  target: EmptyTarget,
  rate: number,
  seconds: number,
  rawDir: string,
): Promise<{ result: EmptyResult }> {
  const server: Server = target === 'nest' ? { service: { world: 'direct', switches: { checkCaches: false, groupIndex: false } } } : 'bare'
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, async () => ({
    measured: await runEmpty(lab, target, rate, seconds, rawDir),
    clockReference: undefined,
  }))
  const { client } = measured
  const cpuMicros = cpuMicrosIn(measured.after.payload) - cpuMicrosIn(measured.before.payload)
  return {
    result: {
      target,
      startedAt,
      clock,
      valid: validRun(client),
      client,
      cpuSeconds: cpuMicros / 1e6,
      cpuPerRequestMs: cpuMicros / 1000 / client.requests,
      quiet,
    },
  }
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
