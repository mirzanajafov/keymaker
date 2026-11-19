import type { IndexEntries } from '@keymaker/service/groups/group-index'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { type ChurnLoad, type ClientResult, type Latencies, runChurn } from './k6.ts'
import type { Lab } from './lab.ts'
import { clockReference, labBusyCores } from './quiet.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { measuredOn, notValidBecause } from './stage.ts'
import { type Latency, latencyOf, statsSince } from './stats.ts'
import { smallWorld } from './worlds.ts'

export interface IndexSummary {
  apply: { member: Latency; nest: Latency; unnest: Latency }
  lag: Latency
  lagsBelowZero: number
  entries: IndexEntries
  builtInMs: number
}

export interface ChurnResult {
  load: ChurnLoad
  commit: string
  startedAt: string
  clock: ClockOffset
  labBusyCores: number | undefined
  generatorCores: number
  clockReference: number | undefined
  valid: boolean
  writes: Latencies & { perSecond: number; requests: number; failedRequests: number; dropped: number }
  checks: ClientResult
  service: ServiceSummary | undefined
  index: IndexSummary | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number }
}

const churnSwitches = { checkCaches: false, groupMode: 'index' } as const

export function indexSummaryOf({ groupIndex }: ServiceStats): IndexSummary {
  const { apply, lag, lagsBelowZero, entries, builtInMs } = groupIndex
  return {
    apply: { member: latencyOf(apply.member), nest: latencyOf(apply.nest), unnest: latencyOf(apply.unnest) },
    lag: latencyOf(lag),
    lagsBelowZero,
    entries,
    builtInMs,
  }
}

export async function runChurnCell(lab: Lab, sampling: Sampling, load: ChurnLoad, rawDir: string, cellClock?: number): Promise<{ result: ChurnResult }> {
  const { asked, churnGroup } = smallWorld(load.world)
  if (churnGroup === undefined) throw new Error(`${load.world} has no group to churn`)
  const question = { ...asked.allowed, allowed: true }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, { service: { world: load.world, switches: churnSwitches } }, async () => {
    const [postgresBefore, generatorBefore] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('k6')])
    const run = await runChurn(lab, load, question, churnGroup, rawDir)
    const [postgresAfter, keymaker, generatorAfter] = await Promise.all([lab.cgroupOf('postgres'), lab.cgroupOf('keymaker'), lab.cgroupOf('k6')])
    const { before, after } = run
    const runMs = run.endedAt - run.startedAt
    const stats = before.stats === undefined || after.stats === undefined ? undefined : statsSince(before.stats, after.stats)
    const postgresCpuUsec = postgresAfter.cpuUsec - postgresBefore.cpuUsec
    const busyCores = stats === undefined ? undefined : labBusyCores(stats.cpuMicros, after.at - before.at, postgresCpuUsec, runMs)
    const reference = busyCores === undefined ? undefined : clockReference(cellClock, busyCores)
    const generatorCores = (generatorAfter.cpuUsec - generatorBefore.cpuUsec) / 1000 / runMs
    return { measured: { ...run, stats, keymaker, postgresCpuUsec, busyCores, reference, generatorCores }, clockReference: reference }
  })
  const { writes, reads } = measured.client
  if (reads === undefined) throw new Error(`k6 sent no checks beside the churn of ${load.world}`)
  if (reads.wrongAnswers > 0) throw new Error(`the service answered ${String(reads.wrongAnswers)} checks of ${load.world} wrong during the churn`)
  const { stats } = measured
  return {
    result: {
      load,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: measured.busyCores,
      generatorCores: measured.generatorCores,
      clockReference: measured.reference,
      valid: writes.failedRequests === 0 && writes.dropped === 0 && notValidBecause(reads, stats === undefined) === undefined,
      writes: { ...writes, perSecond: writes.requests / load.seconds },
      checks: reads,
      service: stats === undefined ? undefined : summaryOf(stats, measured.keymaker.memoryBytes),
      index: stats === undefined ? undefined : indexSummaryOf(stats),
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6 },
    },
  }
}

export function churnUntilQuiet(lab: Lab, sampling: Sampling, load: ChurnLoad, rawDir: string, cellClock?: number): Promise<Outcome<{ result: ChurnResult }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runChurnCell(lab, sampling, load, attemptDir, cellClock))
}
