import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { moveToArchive } from './archive.ts'
import { type CellResult, runUntilQuiet } from './cell.ts'
import { anchor, type Experiment, type Ladder, type MeasuredRun } from './experiments.ts'
import { type EmptyResult, emptyUntilQuiet, type Floor, selectOneFloor } from './floors.ts'
import type { ClientResult } from './k6.ts'
import { fieldsOf } from './json.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Lab, withCleanup } from './lab.ts'
import { isMissing, rawPath, type SessionRoots } from './paths.ts'
import { idleWindow, type QuietRun, type Sampling, type SessionStart, waitUntilQuiet } from './sampling.ts'
import { climb } from './ladder.ts'
import { settleMs } from './stage.ts'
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
  attempts: (CellResult | EmptyResult)[]
}

export interface AnchorRecord extends RunRecord {
  outcome: AnchorOutcome
}

export interface LadderRecord {
  name: string
  run: { ladder: Ladder }
  contaminated: boolean
  steps: RunRecord[]
  knee: { rate: number; reason: string } | undefined
  heldRate: number | undefined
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

const resultFile = /session-(\d+)\.json$/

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

function firstStoodOf(text: string): FirstStood {
  const parsed: unknown = JSON.parse(text)
  const { anchors, cells } = fieldsOf(parsed)
  const { p50Ms } = fieldsOf(fieldsOf(fieldsOf(anchors).opening).outcome)
  if (typeof p50Ms !== 'number' || !Array.isArray(cells)) throw new Error(`a session that stood has no opening anchor p50 or no cells: ${text.slice(0, 200)}`)
  const runs = cells.flatMap((cell: unknown): unknown[] => {
    const { steps } = fieldsOf(cell)
    return Array.isArray(steps) ? steps : [cell]
  })
  const clocks = runs.flatMap((run) => {
    const { name, clock } = fieldsOf(run)
    return typeof name === 'string' && typeof clock === 'number' ? [[name, clock] as const] : []
  })
  return { anchorP50Ms: p50Ms, clocks: Object.fromEntries(clocks) }
}

export async function sessionHistory(experimentName: string, at: SessionRoots): Promise<SessionHistory> {
  const [results, raw, archived] = await Promise.all([
    listed(join(at.results, experimentName)),
    listed(join(at.raw, experimentName)),
    listed(join(at.archive, experimentName)),
  ])
  const stood = results
    .flatMap((entry) => {
      const number = resultFile.exec(entry)?.[1]
      return number === undefined ? [] : [{ entry, number: Number(number) }]
    })
    .sort((first, second) => first.number - second.number)
  const first = stood[0]
  return {
    next: nextSessionNumber([...results, ...raw, ...archived].map((entry) => basename(entry))),
    firstStood: first === undefined ? undefined : firstStoodOf(await readFile(join(at.results, experimentName, first.entry), 'utf8')),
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

async function attempted(lab: Lab, sampling: Sampling, run: MeasuredRun, dir: string, cellClock: number | undefined) {
  if ('empty' in run) return emptyUntilQuiet(lab, sampling, run.empty, anchor.rate, anchor.seconds, dir)
  const outcome = await runUntilQuiet(lab, sampling, run.check, dir, cellClock)
  if (outcome.quiet) await writeFile(`${rawPath(dir)}stats.json`, `${JSON.stringify(outcome.counted.stats)}\n`)
  return outcome
}

async function measured(lab: Lab, sampling: Sampling, run: MeasuredRun, name: string, dir: string, cellClock: number | undefined) {
  const outcome = await attempted(lab, sampling, run, dir, cellClock)
  const counted = outcome.quiet ? outcome.counted.result : undefined
  const record: RunRecord = {
    name,
    run,
    contaminated: !outcome.quiet,
    clock: counted?.quiet.processorPerformanceMean,
    attempts: outcome.attempts.map(({ result }) => result),
  }
  return { record, counted }
}

async function climbed(
  lab: Lab,
  sampling: Sampling,
  ladder: Ladder,
  name: string,
  dir: string,
  clocks: Record<string, number> | undefined,
): Promise<LadderRecord> {
  const steps: RunRecord[] = []
  const { knee, heldRate, contaminatedAt } = await climb(ladder.rates, async (rate) => {
    const step = stepName(ladder, rate)
    const { record, counted } = await measured(lab, sampling, { check: { ...ladder.cell, rate } }, step, `${dir}/${String(rate)}`, clocks?.[step])
    steps.push(record)
    return counted === undefined ? undefined : { rate, valid: counted.valid, p99Ms: counted.client.p99Ms }
  })
  return { name, run: { ladder }, contaminated: contaminatedAt !== undefined, steps, knee, heldRate }
}

function countedCells(cells: readonly (RunRecord | LadderRecord)[]): CountedCell[] {
  return cells.flatMap((ran) => {
    if (!('attempts' in ran) || !('check' in ran.run) || ran.contaminated) return []
    const counted = ran.attempts.at(-1)
    return counted === undefined ? [] : [{ name: ran.name, cell: ran.run.check, p50Ms: counted.client.p50Ms, p99Ms: counted.client.p99Ms }]
  })
}

export async function runSession(lab: Lab, sampling: Sampling, chosen: Experiment, record: SessionRecord): Promise<void> {
  record.startedAt = new Date().toISOString()
  record.commit = lab.commit
  record.start = await waitUntilQuiet(sampling)
  record.floors.selectOne = await selectOneFloor(lab)
  if (chosen.idleWindow) {
    await sleep(settleMs)
    record.floors.idle = await idleWindow(sampling)
  }
  const opening = await measured(lab, sampling, { check: anchor }, 'anchor', `${record.dir}/anchor-opening`, undefined)
  const openingOutcome = anchorOutcome(opening.counted)
  record.anchors.opening = { ...opening.record, outcome: openingOutcome }
  const early = openingProblems(openingOutcome, record.firstStood?.anchorP50Ms)
  if ('failure' in openingOutcome || early.length > 0) {
    record.problems.push(...early)
    return
  }
  const invalidFloors: string[] = []
  for (const run of shuffled(chosen.runs, record.session)) {
    const name = runName(run)
    if ('ladder' in run) {
      record.cells.push(await climbed(lab, sampling, run.ladder, name, `${record.dir}/${name}`, record.firstStood?.clocks))
      continue
    }
    const { record: ran, counted } = await measured(lab, sampling, run, name, `${record.dir}/${name}`, record.firstStood?.clocks[name])
    record.cells.push(ran)
    if ('empty' in run && counted !== undefined && !counted.valid) invalidFloors.push(name)
  }
  if (chosen.relativeTo !== undefined) record.relative = relativeTo(chosen.relativeTo, countedCells(record.cells))
  const closing = await measured(lab, sampling, { check: anchor }, 'anchor', `${record.dir}/anchor-closing`, undefined)
  const closingOutcome = anchorOutcome(closing.counted)
  record.anchors.closing = { ...closing.record, outcome: closingOutcome }
  const contaminated = record.cells.filter(({ contaminated: noisy }) => noisy).map(({ name }) => name)
  record.problems.push(...closingProblems(openingOutcome.p50Ms, closingOutcome, contaminated, invalidFloors))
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
