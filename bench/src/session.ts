import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { moveToArchive } from './archive.ts'
import { type Cell, type CellResult, type Outcome, runUntilQuiet } from './cell.ts'
import { type ChurnResult, churnUntilQuiet } from './churn.ts'
import { anchor, type Experiment, type Ladder, type MeasuredRun, type Run } from './experiments.ts'
import { type EmptyResult, emptyUntilQuiet, type Floor, selectOneFloor } from './floors.ts'
import { type ChurnLoad, type ClientResult, type EmptyTarget, type HotCell, type OrgCell, type RequestLog, type WriteLoad } from './k6.ts'
import { fieldsOf } from './json.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Lab, withCleanup } from './lab.ts'
import { isMissing, rawPath, sessionFile, type SessionRoots } from './paths.ts'
import { idleWindow, type QuietRun, type Sampling, type SessionStart, waitUntilQuiet } from './sampling.ts'
import { climb, type ClimbOutcome, type StepReading, stepReading } from './ladder.ts'
import { type HotResult, hotUntilQuiet } from './hot.ts'
import { type OrgNeeds, orgNeedsOfCells, type OrgQuestions, orgQuestionsIn, type OrgResult, orgStepReading, orgUntilQuiet } from './org.ts'
import { scripted, stepOf } from './scripts.ts'
import { settleMs } from './stage.ts'
import type { RunStats } from './stats.ts'
import { type WriteResult, writesUntilQuiet } from './writes.ts'
import {
  type AnchorOutcome,
  closingProblems,
  type CountedCell,
  nextSessionNumber,
  openingProblems,
  type Relative,
  relativeTo,
  runName,
  shuffled,
  stepName,
} from './session-rules.ts'

export interface RunRecord {
  name: string
  run: MeasuredRun
  contaminated: boolean
  clock: number | undefined
  attempts: (CellResult | EmptyResult | WriteResult | ChurnResult | OrgResult | HotResult)[]
}

export interface AnchorRecord extends RunRecord {
  outcome: AnchorOutcome
}

export interface LadderRecord {
  name: string
  run: { ladder: Ladder }
  contaminated: boolean
  steps: RunRecord[]
  outcome: ClimbOutcome
}

export interface SessionRecord {
  experiment: string
  session: number
  dir: string
  firstStood: FirstStood | undefined
  commit: string | undefined
  startedAt: string | undefined
  stood: boolean
  problems: string[]
  start: SessionStart | undefined
  floors: { selectOne: Floor | undefined; idle: QuietRun | undefined }
  anchors: { opening: AnchorRecord | undefined; closing: AnchorRecord | undefined }
  cells: (RunRecord | LadderRecord)[]
  relative: Record<string, Relative> | undefined
}

export interface FirstStood {
  anchorP50Ms: number
  clocks: Record<string, number>
}

export interface SessionHistory {
  next: number
  firstStood: FirstStood | undefined
}

async function listed(dir: string): Promise<string[]> {
  try {
    return await readdir(dir, { recursive: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

export function localDate(time = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(time.getFullYear())}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`
}

export interface StoodSession {
  file: string
  record: SessionRecord
}

function stoodIn(entries: readonly string[]): string[] {
  return entries
    .flatMap((entry) => {
      const number = sessionFile.exec(entry)?.[1]
      return number === undefined ? [] : [{ entry, number: Number(number) }]
    })
    .sort((first, second) => first.number - second.number)
    .map(({ entry }) => entry)
}

function isStoodSession(value: unknown): value is SessionRecord {
  const { experiment, session, stood, anchors, cells } = fieldsOf(value)
  return typeof experiment === 'string' && typeof session === 'number' && stood === true && typeof anchors === 'object' && Array.isArray(cells)
}

async function stoodSessionIn(path: string): Promise<SessionRecord> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!isStoodSession(parsed)) throw new Error(`${path} does not hold a session that stood`)
  return parsed
}

export async function stoodSessions(experimentName: string, at: Pick<SessionRoots, 'results'>): Promise<StoodSession[]> {
  const dir = join(at.results, experimentName)
  return Promise.all(stoodIn(await listed(dir)).map(async (entry) => ({ file: join(experimentName, entry), record: await stoodSessionIn(join(dir, entry)) })))
}

function firstStoodOf(record: SessionRecord): FirstStood {
  const opening = record.anchors.opening?.outcome
  if (opening === undefined || 'failure' in opening) throw new Error(`session ${String(record.session)} of ${record.experiment} has no opening p50`)
  const runs = record.cells.flatMap((cell) => ('steps' in cell ? cell.steps : [cell]))
  const clocks = runs.flatMap(({ name, clock }) => (clock === undefined ? [] : [[name, clock] as const]))
  return { anchorP50Ms: opening.p50Ms, clocks: Object.fromEntries(clocks) }
}

export async function sessionHistory(experimentName: string, at: SessionRoots): Promise<SessionHistory> {
  const [results, raw, archived] = await Promise.all([
    listed(join(at.results, experimentName)),
    listed(join(at.raw, experimentName)),
    listed(join(at.archive, experimentName)),
  ])
  const first = stoodIn(results)[0]
  return {
    next: nextSessionNumber([...results, ...raw, ...archived].map((entry) => basename(entry))),
    firstStood: first === undefined ? undefined : firstStoodOf(await stoodSessionIn(join(at.results, experimentName, first))),
  }
}

export function newSession(chosen: Experiment, history: SessionHistory): SessionRecord {
  return {
    experiment: chosen.name,
    session: history.next,
    dir: `${chosen.name}/${localDate()}/session-${String(history.next)}`,
    firstStood: history.firstStood,
    commit: undefined,
    startedAt: undefined,
    stood: false,
    problems: [],
    start: undefined,
    floors: { selectOne: undefined, idle: undefined },
    anchors: { opening: undefined, closing: undefined },
    cells: [],
    relative: undefined,
  }
}

function anchorOutcome(counted: { valid: boolean; client: ClientResult } | undefined): AnchorOutcome {
  if (counted === undefined) return { failure: 'was contaminated' }
  if (!counted.valid) {
    return { failure: `wasn't valid, with ${String(counted.client.dropped)} dropped iterations and ${String(counted.client.failedRequests)} failed requests` }
  }
  return { p50Ms: counted.client.p50Ms }
}

interface Measured<R> {
  record: RunRecord
  counted: R | undefined
}

export interface Measurer {
  cell(cell: Cell, name: string, dir: string, clock: number | undefined, requests: RequestLog): Promise<Measured<CellResult>>
  empty(target: EmptyTarget, name: string, dir: string): Promise<Measured<EmptyResult>>
  write(load: WriteLoad, name: string, dir: string, clock: number | undefined): Promise<Measured<WriteResult>>
  churn(load: ChurnLoad, name: string, dir: string, clock: number | undefined): Promise<Measured<ChurnResult>>
  org(cell: OrgCell, name: string, dir: string, clock: number | undefined): Promise<Measured<OrgResult>>
  hot(cell: HotCell, name: string, dir: string, clock: number | undefined): Promise<Measured<HotResult>>
}

function recordOf<R extends CellResult | EmptyResult | WriteResult | ChurnResult | OrgResult | HotResult>(
  run: MeasuredRun,
  name: string,
  outcome: Outcome<{ result: R }>,
): Measured<R> {
  const counted = outcome.quiet ? outcome.counted.result : undefined
  return {
    record: { name, run, contaminated: !outcome.quiet, clock: counted?.quiet.processorPerformanceMean, attempts: outcome.attempts.map(({ result }) => result) },
    counted,
  }
}

async function keepStats(outcome: Outcome<{ stats: RunStats | undefined }>, dir: string): Promise<void> {
  if (outcome.quiet && outcome.counted.stats !== undefined) await writeFile(`${rawPath(dir)}stats.json`, `${JSON.stringify(outcome.counted.stats)}\n`)
}

function labMeasurer(lab: Lab, sampling: Sampling, questionsDir: string, needs: OrgNeeds): Measurer {
  let questions: Promise<OrgQuestions> | undefined
  const readsDir = `/raw/${questionsDir}`
  return {
    cell: async (cell, name, dir, clock, requests) => {
      const outcome = await runUntilQuiet(lab, sampling, scripted({ check: cell }, readsDir), dir, requests, clock)
      await keepStats(outcome, dir)
      return recordOf({ check: cell }, name, outcome)
    },
    empty: async (target, name, dir) => recordOf({ empty: target }, name, await emptyUntilQuiet(lab, sampling, scripted({ empty: target }, readsDir), dir)),
    write: async (load, name, dir, clock) =>
      recordOf({ write: load }, name, await writesUntilQuiet(lab, sampling, scripted({ write: load }, readsDir), dir, clock)),
    churn: async (load, name, dir, clock) =>
      recordOf({ churn: load }, name, await churnUntilQuiet(lab, sampling, scripted({ churn: load }, readsDir), dir, clock)),
    org: async (cell, name, dir, clock) => {
      questions ??= orgQuestionsIn(lab, questionsDir, needs)
      const outcome = await orgUntilQuiet(lab, sampling, scripted({ org: cell }, readsDir), await questions, dir, clock)
      await keepStats(outcome, dir)
      return recordOf({ org: cell }, name, outcome)
    },
    hot: async (cell, name, dir, clock) => {
      questions ??= orgQuestionsIn(lab, questionsDir, needs)
      await questions
      const outcome = await hotUntilQuiet(lab, sampling, scripted({ hot: cell }, readsDir), dir, clock)
      await keepStats(outcome, dir)
      return recordOf({ hot: cell }, name, outcome)
    },
  }
}

async function climbed(measure: Measurer, ladder: Ladder, name: string, dir: string, clocks: Record<string, number> | undefined): Promise<LadderRecord> {
  const steps: RunRecord[] = []
  const stepped = <R>({ record, counted }: Measured<R>, reading: (result: R) => StepReading) => {
    steps.push(record)
    return counted === undefined ? undefined : reading(counted)
  }
  const outcome = await climb(ladder.rates, async (rate) => {
    const step = stepName(ladder, rate)
    const stepDir = `${dir}/${String(rate)}`
    const run = stepOf(ladder, rate)
    return 'org' in run
      ? stepped(await measure.org(run.org, step, stepDir, clocks?.[step]), orgStepReading)
      : stepped(await measure.cell(run.check, step, stepDir, clocks?.[step], 'dropped'), stepReading)
  })
  return { name, run: { ladder }, contaminated: outcome.kind === 'contaminated', steps, outcome }
}

function stopped(record: SessionRecord, what: string): false {
  record.problems.push(`${what} was contaminated, so the session stopped there`)
  return false
}

const runKinds = [
  ['empty', 'floors'],
  ['write', 'write runs'],
  ['churn', 'churn runs'],
  ['org', 'org runs'],
  ['hot', 'hot cells'],
] as const

type RunKind = (typeof runKinds)[number][0]

function measuredBy(
  measure: Measurer,
  run: Exclude<MeasuredRun, { check: Cell }>,
  name: string,
  dir: string,
  clock: number | undefined,
): [RunKind, Promise<Measured<{ valid: boolean }>>] {
  if ('empty' in run) return ['empty', measure.empty(run.empty, name, dir)]
  if ('write' in run) return ['write', measure.write(run.write, name, dir, clock)]
  if ('churn' in run) return ['churn', measure.churn(run.churn, name, dir, clock)]
  if ('org' in run) return ['org', measure.org(run.org, name, dir, clock)]
  return ['hot', measure.hot(run.hot, name, dir, clock)]
}

export async function measureCells(measure: Measurer, record: SessionRecord, runs: readonly Run[], reference: string | undefined): Promise<boolean> {
  const counted: CountedCell[] = []
  const invalid = new Map<RunKind, string[]>()
  for (const run of runs) {
    const name = runName(run)
    const dir = `${record.dir}/${name}`
    if ('ladder' in run) {
      const ladder = await climbed(measure, run.ladder, name, dir, record.firstStood?.clocks)
      record.cells.push(ladder)
      if (ladder.outcome.kind === 'contaminated') return stopped(record, `${name} at ${String(ladder.outcome.rate)} a second`)
      continue
    }
    if ('check' in run) {
      const cell = await measure.cell(run.check, name, dir, record.firstStood?.clocks[name], 'kept')
      record.cells.push(cell.record)
      if (cell.counted === undefined) return stopped(record, name)
      if (cell.counted.valid) counted.push({ name, cell: run.check, p50Ms: cell.counted.client.p50Ms, p99Ms: cell.counted.client.p99Ms })
      continue
    }
    const [kind, measuring] = measuredBy(measure, run, name, dir, record.firstStood?.clocks[name])
    const measured = await measuring
    record.cells.push(measured.record)
    if (measured.counted === undefined) return stopped(record, name)
    if (!measured.counted.valid) invalid.set(kind, [...(invalid.get(kind) ?? []), name])
  }
  for (const [kind, label] of runKinds) {
    const names = invalid.get(kind)
    if (names !== undefined) record.problems.push(`these ${label} weren't valid: ${names.join(', ')}`)
  }
  if (reference !== undefined) record.relative = relativeTo(reference, counted)
  return true
}

export function orgNeedsOf(runs: readonly Run[]): OrgNeeds {
  const cells = runs.flatMap((run): OrgCell[] => {
    if ('org' in run) return [run.org]
    if ('ladder' in run && 'org' in run.ladder) {
      const { org, rates } = run.ladder
      return rates.map((rate) => ({ ...org, rate }))
    }
    return []
  })
  return orgNeedsOfCells(
    cells,
    runs.some((run) => 'hot' in run),
  )
}

export async function runSession(lab: Lab, sampling: Sampling, chosen: Experiment, record: SessionRecord): Promise<void> {
  record.startedAt = new Date().toISOString()
  record.commit = lab.commit
  record.start = await waitUntilQuiet(sampling, `${rawPath(record.dir)}start.json`)
  record.floors.selectOne = await selectOneFloor(lab)
  if (chosen.idleWindow) {
    await sleep(settleMs)
    record.floors.idle = await idleWindow(sampling)
  }
  const measure = labMeasurer(lab, sampling, `${record.dir}/org-questions`, orgNeedsOf(chosen.runs))
  const opening = await measure.cell(anchor, 'anchor', `${record.dir}/anchor-opening`, undefined, 'kept')
  const openingOutcome = anchorOutcome(opening.counted)
  record.anchors.opening = { ...opening.record, outcome: openingOutcome }
  const early = openingProblems(openingOutcome, record.firstStood?.anchorP50Ms)
  if ('failure' in openingOutcome || early.length > 0) {
    record.problems.push(...early)
    return
  }
  if (!(await measureCells(measure, record, shuffled(chosen.runs, record.session), chosen.relativeTo))) return
  const closing = await measure.cell(anchor, 'anchor', `${record.dir}/anchor-closing`, undefined, 'kept')
  const closingOutcome = anchorOutcome(closing.counted)
  record.anchors.closing = { ...closing.record, outcome: closingOutcome }
  record.problems.push(...closingProblems(openingOutcome.p50Ms, closingOutcome))
  record.stood = record.problems.length === 0
}

async function keepAndArchive(record: SessionRecord, at: SessionRoots): Promise<{ kept: string; archived: number }> {
  const kept = record.stood ? join(at.results, `${record.dir}.json`) : join(at.raw, record.dir, 'session.json')
  await mkdir(dirname(kept), { recursive: true })
  await writeFile(kept, `${JSON.stringify(record, null, 2)}\n`)
  return { kept, archived: await moveToArchive(join(at.raw, record.dir), join(at.archive, record.dir)) }
}

export async function keepingTheRecord(
  record: SessionRecord,
  at: SessionRoots,
  run: () => Promise<void>,
  checkStopped: () => Promise<void>,
): Promise<{ kept: string; archived: number } | undefined> {
  let finished: { kept: string; archived: number } | undefined
  await withCleanup(
    async () => {
      try {
        await run()
      } catch (error) {
        record.stood = false
        record.problems.push(`the session stopped on an error: ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    },
    async () => {
      if (record.startedAt !== undefined) finished = await keepAndArchive(record, at)
    },
  )
  await checkStopped()
  return finished
}
