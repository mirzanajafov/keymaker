import type { HistogramSnapshot } from '@keymaker/service/stats/histogram'
import type { IndexEntries } from '@keymaker/service/groups/group-index'
import { type Outcome, rerunInAttempts, type ServiceSummary, summaryOf } from './cell.ts'
import type { ClockOffset } from './clock.ts'
import { type ChurnLoad, type ClientResult, type K6Script, type Latencies, questionSettings, runChurn } from './k6.ts'
import { type Lab, serviceUrlInLab } from './lab.ts'
import type { QuietRun, Sampling } from './sampling.ts'
import { accounted, measuredOn, notValidBecause, type Server, writesNotValidBecause } from './stage.ts'
import { type Latency, latencyOf, type RunStats } from './stats.ts'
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

export function indexSummaryOf({ groupIndex }: Pick<RunStats, 'groupIndex'>): IndexSummary {
  const { apply, lag, lagsBelowZero, entries, builtInMs } = groupIndex
  return {
    apply: { member: countedLatencyOf(apply.member), nest: countedLatencyOf(apply.nest), unnest: countedLatencyOf(apply.unnest) },
    lag: countedLatencyOf(lag),
    lagsBelowZero,
    entries,
    builtInMs,
  }
}

export function churnScript(load: ChurnLoad): K6Script {
  const { asked, churnGroup } = smallWorld(load.world)
  if (churnGroup === undefined) throw new Error(`${load.world} has no group to churn`)
  const settings = {
    SERVICE_URL: serviceUrlInLab,
    ...questionSettings({ ...asked.allowed, allowed: true }),
    ...questionSettings({ ...asked.denied, allowed: false }, 'DENIED_'),
    CHURN: load.mode,
    CHURN_GROUP: churnGroup,
    WRITES_RATE: String(load.writesRate),
    QUESTION_RATE: String(load.questionRate),
  }
  return { script: 'churn.ts', settings, seconds: load.seconds }
}

export async function runChurnCell(lab: Lab, sampling: Sampling, load: ChurnLoad, rawDir: string, cellClock?: number): Promise<{ result: ChurnResult }> {
  const k6 = churnScript(load)
  const server: Server = { service: { world: load.world, switches: churnSwitches } }
  const startedAt = new Date().toISOString()
  const { measured, clock, quiet } = await measuredOn(lab, sampling, server, () => accounted(lab, server, () => runChurn(lab, k6, rawDir), cellClock))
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
        writesNotValidBecause(writes) === undefined &&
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
