import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { type Cell, type CellResult, runUntilQuiet } from './cell.ts'
import { anchor, type Experiment } from './experiments.ts'
import { fieldsOf } from './json.ts'
import type { Lab } from './lab.ts'
import { archiveRoot, rawPath, rawRoot, resultsRoot } from './paths.ts'
import { type Sampling, type SessionStart, waitUntilQuiet } from './sampling.ts'
import { cellName, nextSessionNumber, sessionProblems, shuffled } from './session-rules.ts'

export interface RunRecord {
  name: string
  cell: Cell
  contaminated: boolean
  attempts: CellResult[]
}

export interface AnchorRecord extends RunRecord {
  p50Ms: number | undefined
}

export interface SessionRecord {
  experiment: string
  session: number
  dir: string
  commit: string
  startedAt: string
  stood: boolean
  problems: string[]
  start: SessionStart
  anchors: { opening: AnchorRecord; closing: AnchorRecord | undefined }
  cells: RunRecord[]
}

export interface SessionHistory {
  next: number
  firstStoodAnchorP50Ms: number | undefined
}

const resultFile = /session-(\d+)\.json$/
const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

async function listed(dir: string): Promise<string[]> {
  try {
    return await readdir(dir, { recursive: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

function localDate(time = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(time.getFullYear())}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`
}

function openingAnchorP50(text: string): number {
  const parsed: unknown = JSON.parse(text)
  const { p50Ms } = fieldsOf(fieldsOf(fieldsOf(parsed).anchors).opening)
  if (typeof p50Ms !== 'number') throw new Error(`a session that stood has no opening anchor p50: ${text.slice(0, 200)}`)
  return p50Ms
}

export async function sessionHistory(experimentName: string, roots = { results: resultsRoot, raw: rawRoot, archive: archiveRoot }): Promise<SessionHistory> {
  const [results, raw, archived] = await Promise.all([
    listed(join(roots.results, experimentName)),
    listed(join(roots.raw, experimentName)),
    listed(join(roots.archive, experimentName)),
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
    firstStoodAnchorP50Ms: first === undefined ? undefined : openingAnchorP50(await readFile(join(roots.results, experimentName, first.entry), 'utf8')),
  }
}

async function measured(lab: Lab, sampling: Sampling, cell: Cell, name: string, dir: string, reference: number | undefined) {
  const outcome = await runUntilQuiet(lab, sampling, cell, dir, reference)
  if (outcome.quiet) await writeFile(`${rawPath(dir)}stats.json`, `${JSON.stringify(outcome.counted.stats)}\n`)
  const record: RunRecord = { name, cell, contaminated: !outcome.quiet, attempts: outcome.attempts.map(({ result }) => result) }
  return { record, counted: outcome.quiet ? outcome.counted.result : undefined }
}

export async function runSession(lab: Lab, sampling: Sampling, chosen: Experiment, history: SessionHistory): Promise<SessionRecord> {
  const session = history.next
  const dir = `${chosen.name}/${localDate()}/session-${String(session)}`
  const startedAt = new Date().toISOString()
  const start = await waitUntilQuiet(sampling)
  const opening = await measured(lab, sampling, anchor, 'anchor', `${dir}/anchor-opening`, undefined)
  const reference = opening.counted?.quiet.processorPerformanceMean
  const cells: RunRecord[] = []
  let closing: Awaited<ReturnType<typeof measured>> | undefined
  if (opening.counted !== undefined) {
    for (const cell of shuffled(chosen.cells, session))
      cells.push((await measured(lab, sampling, cell, cellName(cell), `${dir}/${cellName(cell)}`, reference)).record)
    closing = await measured(lab, sampling, anchor, 'anchor', `${dir}/anchor-closing`, reference)
  }
  const problems = sessionProblems(
    { opening: opening.counted?.client.p50Ms, closing: closing?.counted?.client.p50Ms, firstStood: history.firstStoodAnchorP50Ms },
    cells.filter(({ contaminated }) => contaminated).map(({ name }) => name),
  )
  return {
    experiment: chosen.name,
    session,
    dir,
    commit: lab.commit,
    startedAt,
    stood: problems.length === 0,
    problems,
    start,
    anchors: {
      opening: { ...opening.record, p50Ms: opening.counted?.client.p50Ms },
      closing: closing === undefined ? undefined : { ...closing.record, p50Ms: closing.counted?.client.p50Ms },
    },
    cells,
  }
}

export async function keepSession(record: SessionRecord): Promise<string> {
  const file = record.stood ? join(resultsRoot, `${record.dir}.json`) : join(rawPath(record.dir), 'session.json')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`)
  return file
}
