import type { HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { IndexEntries } from '@keymaker/service/groups/group-index'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { type ChurnLoad, type ClientResult, type Latencies, runChurn } from './k6.ts'
import type { Lab } from './lab.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { accounted, measuredOn, notValidBecause, type Server } from './stage.ts'
import { type Latency, latencyOf, statsDuring } from './stats.ts'
import { smallWorld } from './worlds.ts'

export type CountedLatency = Latency & { count: number }

export interface IndexSummary {
  apply: { member: CountedLatency | undefined; nest: CountedLatency | undefined; unnest: CountedLatency | undefined }
  lag: CountedLatency | undefined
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
  checks: { allowed: ClientResult; denied: ClientResult }
  service: ServiceSummary | undefined
  index: IndexSummary | undefined
  quiet: QuietRun
  postgres: { cpuSecondsWholeRun: number }
}

const churnSwitches = { checkCaches: false, groupMode: 'index' } as const

function countedLatencyOf(histogram: HistogramSnapshot): CountedLatency | undefined {
  return histogram.count === 0 ? undefined : { ...latencyOf(histogram), count: histogram.count }
}

export function indexSummaryOf({ groupIndex }: ServiceStats): IndexSummary {
  const { apply, lag, lagsBelowZero, entries, builtInMs } = groupIndex
  return {
    apply: { member: countedLatencyOf(apply.member), nest: countedLatencyOf(apply.nest), unnest: countedLatencyOf(apply.unnest) },
    lag: countedLatencyOf(lag),
    lagsBelowZero,
    entries,
    builtInMs,
  }
}

export async function runChurnCell(lab: Lab, sampling: Sampling, load: ChurnLoad, rawDir: string, cellClock?: number): Promise<{ result: ChurnResult }> {
  const { asked, churnGroup } = smallWorld(load.world)
  if (churnGroup === undefined) throw new Error(`${load.world} has no group to churn`)
  const server: Server = { service: { world: load.world, switches: churnSwitches } }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, () =>
    accounted(
      lab,
      server,
      async () => {
        const run = await runChurn(lab, load, asked, churnGroup, rawDir)
        return { ...run, stats: statsDuring(run) }
      },
      ({ stats }) => stats?.cpuMicros,
      cellClock,
    ),
  )
  const { writes, allowed, denied } = measured.client
  const wrongAnswers = allowed.wrongAnswers + denied.wrongAnswers
  if (wrongAnswers > 0) throw new Error(`the service answered ${String(wrongAnswers)} checks of ${load.world} wrong during the churn`)
  const { stats } = measured
  const statsReadFailed = stats === undefined
  return {
    result: {
      load,
      commit: lab.commit,
      startedAt,
      clock,
      labBusyCores: measured.busyCores,
      generatorCores: measured.generatorCores,
      clockReference: measured.reference,
      valid:
        writes.failedRequests === 0 &&
        writes.dropped === 0 &&
        notValidBecause(allowed, statsReadFailed) === undefined &&
        notValidBecause(denied, statsReadFailed) === undefined,
      writes: { ...writes, perSecond: writes.requests / load.seconds },
      checks: { allowed, denied },
      service: stats === undefined ? undefined : summaryOf(stats, measured.serverMemoryBytes),
      index: stats === undefined ? undefined : indexSummaryOf(stats),
      quiet,
      postgres: { cpuSecondsWholeRun: measured.postgresCpuUsec / 1e6 },
    },
  }
}

export function churnUntilQuiet(lab: Lab, sampling: Sampling, load: ChurnLoad, rawDir: string, cellClock?: number): Promise<Outcome<{ result: ChurnResult }>> {
  return rerunInAttempts(rawDir, (attemptDir) => runChurnCell(lab, sampling, load, attemptDir, cellClock))
}
