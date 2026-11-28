import type { Cell } from './cell.ts'
import { freshSettledAfterMs, hotFolderRate, hotFolderSeconds, hotTargets } from '../k6/keys.ts'
import { anchor, experiments, floor, type Ladder, type MeasuredRun } from './experiments.ts'
import {
  type ChurnLoad,
  type EmptyTarget,
  type HotCell,
  k6Environment,
  type K6Script,
  type OrgCell,
  orgAskingOf,
  orgChecksPerWrite,
  questionSettings,
  warmUpSeconds,
  type WriteLoad,
} from './k6.ts'
import { bareUrlInLab, bPrototypeUrlInLab, serviceUrlInLab, spiceDbGatewayInLab, spiceDbGrpcInLab, spiceDbMetricsInLab } from './lab.ts'
import { shortestRunSeconds } from './sampling.ts'
import type { SpiceDbArm, SpiceDbTransport } from './spicedb-arms.ts'
import { type SmallWorld, smallWorld, writeWorld } from './worlds.ts'

export interface Scripted<R extends MeasuredRun> {
  run: R
  k6: K6Script
}

const hotFolderWarmUpSeconds = 10

type Asking = Pick<SmallWorld, 'asked' | 'churnGroup'>

const asking = new Map<string, Asking>()

function askingIn(world: string): Asking {
  const known = asking.get(world)
  if (known !== undefined) return known
  const { asked, churnGroup } = smallWorld(world)
  asking.set(world, { asked, churnGroup })
  return { asked, churnGroup }
}

function targetOf(spiceDb: SpiceDbArm | undefined): Record<string, string> {
  if (spiceDb === undefined) return { TARGET: 'keymaker', SERVICE_URL: serviceUrlInLab }
  const address = spiceDb.transport === 'grpc' ? { SPICEDB_GRPC: spiceDbGrpcInLab } : { SPICEDB_HTTP: spiceDbGatewayInLab }
  return { TARGET: `spicedb-${spiceDb.transport}`, ...address, SPICEDB_METRICS: spiceDbMetricsInLab }
}

export function checksScript(cell: Cell): K6Script {
  const question = { ...askingIn(cell.world).asked[cell.subject], allowed: cell.subject === 'allowed' }
  return {
    script: 'check.ts',
    settings: { ...targetOf(cell.spiceDb), ...questionSettings(question), RATE: String(cell.rate) },
    seconds: cell.seconds,
    warmUpSeconds,
  }
}

export function writesScript(load: WriteLoad): K6Script {
  const settings = {
    ...questionSettings({ ...askingIn(writeWorld).asked.allowed, allowed: true }),
    SERVICE_URL: load.scheme === 'a' ? serviceUrlInLab : bPrototypeUrlInLab,
    WRITERS: String(load.writers),
    TUPLES: String(load.tuplesPerWrite),
    READS_RATE: String(load.readsRate ?? 0),
  }
  return { script: 'write.ts', settings, seconds: load.seconds, warmUpSeconds }
}

export function churnScript(load: ChurnLoad): K6Script {
  const { asked, churnGroup } = askingIn(load.world)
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
  return { script: 'churn.ts', settings, seconds: load.seconds, warmUpSeconds }
}

export function orgScript(cell: OrgCell, readsDir: string): K6Script {
  const { rate, seconds, freshness, freshShare } = cell
  if (rate % orgChecksPerWrite !== 0) {
    throw new Error(
      `an org run's rate must be a multiple of ${String(orgChecksPerWrite)}, so its writes come to a whole number a second, and ${String(rate)} isn't`,
    )
  }
  const { freshRate } = orgAskingOf(cell)
  if (!Number.isInteger(freshRate) || freshShare < 0 || freshShare >= 100) {
    throw new Error(`an org run's fresh share must leave whole fresh and plain checks a second, and ${String(freshShare)}% of ${String(rate)} doesn't`)
  }
  const settings = {
    ...targetOf(cell.spiceDb),
    READS_DIR: readsDir,
    RATE: String(rate),
    FRESH_RATE: String(freshRate),
    SETTLE_MS: String(cell.settleMs),
    WRITES_RATE: String(rate / orgChecksPerWrite),
    CONSISTENCY: freshness === 'fully_consistent' ? 'fully_consistent' : 'minimize_latency',
  }
  return { script: 'org.ts', settings, seconds, warmUpSeconds }
}

export function hotScript({ target, spiceDb }: HotCell, readsDir: string): K6Script {
  const settings = { ...targetOf(spiceDb), READS_DIR: readsDir, HOT: target }
  const k6 =
    target === 'document'
      ? { script: 'hot.ts', settings, seconds: shortestRunSeconds, warmUpSeconds }
      : { script: 'hot.ts', settings: { ...settings, RATE: String(hotFolderRate) }, seconds: hotFolderSeconds, warmUpSeconds: hotFolderWarmUpSeconds }
  if (k6.seconds < shortestRunSeconds) {
    throw new Error(`the hot ${target}'s measured part is ${String(k6.seconds)} s, under the ${String(shortestRunSeconds)} s the quiet check needs`)
  }
  return k6
}

export function emptyScript(target: EmptyTarget): K6Script {
  const urls =
    target === 'nest'
      ? { URL: `${serviceUrlInLab}/internal/empty`, CPU_URL: `${serviceUrlInLab}/internal/stats` }
      : { URL: `${bareUrlInLab}/empty`, CPU_URL: `${bareUrlInLab}/cpu` }
  return { script: 'empty.ts', settings: { ...urls, RATE: String(floor.rate) }, seconds: floor.seconds, warmUpSeconds }
}

export function scriptOf(run: MeasuredRun, readsDir: string): K6Script {
  if ('check' in run) return checksScript(run.check)
  if ('write' in run) return writesScript(run.write)
  if ('churn' in run) return churnScript(run.churn)
  if ('empty' in run) return emptyScript(run.empty)
  if ('org' in run) return orgScript(run.org, readsDir)
  return hotScript(run.hot, readsDir)
}

export function scripted<R extends MeasuredRun>(run: R, readsDir: string): Scripted<R> {
  return { run, k6: scriptOf(run, readsDir) }
}

export function stepOf(ladder: Ladder, rate: number): { check: Cell } | { org: OrgCell } {
  return 'org' in ladder ? { org: { ...ladder.org, rate } } : { check: { ...ladder.cell, rate } }
}

const sessionRuns = (): MeasuredRun[] => [
  { check: anchor },
  ...experiments
    .flatMap(({ runs: planned }) => planned)
    .flatMap((run): MeasuredRun[] => ('ladder' in run ? run.ladder.rates.map((rate) => stepOf(run.ladder, rate)) : [run])),
]

const spiceDbRuns = (transport: SpiceDbTransport): MeasuredRun[] => {
  const spiceDb: SpiceDbArm = { transport, setup: 'matched' }
  return [
    { check: { ...anchor, switches: { checkCaches: true, groupMode: 'walk', quantumMs: 1000 }, spiceDb } },
    { org: { rate: 100, seconds: 70, freshness: { quantumMs: 1000 }, dedup: true, freshShare: 50, settleMs: freshSettledAfterMs, spiceDb } },
    ...hotTargets.map((target) => ({ hot: { target, dedup: true, spiceDb } })),
  ]
}

const distinct = (scripts: readonly K6Script[]) => [...new Map(scripts.map((k6) => [JSON.stringify([k6.script, k6Environment(k6)]), k6])).values()]

export function sessionScripts(readsDir: string): K6Script[] {
  return distinct(sessionRuns().map((run) => scriptOf(run, readsDir)))
}

export function inspectedScripts(readsDir: string): K6Script[] {
  return distinct([...sessionRuns(), ...spiceDbRuns('grpc'), ...spiceDbRuns('http')].map((run) => scriptOf(run, readsDir)))
}
