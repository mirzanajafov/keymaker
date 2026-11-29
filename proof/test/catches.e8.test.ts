import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { catches, howCaught, type PlantedCatch, runCatch } from '../src/catches.ts'
import { type History, operationsSent } from '../src/history.ts'
import type { CatchOutcome } from '../src/verify.ts'
import { bugsOf, required, seedsOf, type Spread, spreadOf } from './e8.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const results = required('E8_RESULTS')
const seeds = seedsOf(process.env.E8_SEEDS ?? '1001-1020')
const asked = bugsOf(
  process.env.E8_BUGS,
  catches.map(({ bug }) => bug),
)
const planned = catches.filter(({ bug }) => asked.includes(bug)).flatMap((planted) => seeds.map((seed) => ({ bug: planted.bug, seed, planted })))

interface CatchRun {
  bug: PlantedBug
  seed: number
  capMs: number
  outcome: CatchOutcome['kind'] | 'error'
  by: string | undefined
  atMs: number | undefined
  operations: number
  message: string | undefined
}

function e8CapMs({ slowestInStep9Ms, capSeconds }: PlantedCatch): number {
  return Math.max(Math.ceil((3 * slowestInStep9Ms) / 1000), capSeconds) * 1000
}

function sentBy(history: History, at: number): number {
  return operationsSent(history).filter(({ sentAt }) => sentAt <= at).length
}

function recorded(bug: PlantedBug, seed: number, capMs: number, history: History, outcome: CatchOutcome): CatchRun {
  if (outcome.kind === 'missed') {
    return { bug, seed, capMs, outcome: 'missed', by: undefined, atMs: undefined, operations: sentBy(history, Infinity), message: undefined }
  }
  return { bug, seed, capMs, outcome: outcome.kind, ...howCaught(outcome.by, history), operations: sentBy(history, outcome.by.at), message: outcome.by.message }
}

interface BugSummary {
  runs: number
  caught: number
  missed: number
  failed: number
  errors: number
  operations: Spread | undefined
  seconds: Spread | undefined
}

function summaryOf(runs: readonly CatchRun[]): Record<string, BugSummary> {
  return Object.fromEntries(
    catches
      .filter(({ bug }) => runs.some((run) => run.bug === bug))
      .map(({ bug }): [string, BugSummary] => {
        const ofBug = runs.filter((run) => run.bug === bug)
        const caught = ofBug.filter((run) => run.outcome === 'caught')
        return [
          bug,
          {
            runs: ofBug.length,
            caught: caught.length,
            missed: ofBug.filter((run) => run.outcome === 'missed').length,
            failed: ofBug.filter((run) => run.outcome === 'failed').length,
            errors: ofBug.filter((run) => run.outcome === 'error').length,
            operations: spreadOf(caught.map((run) => run.operations)),
            seconds: spreadOf(caught.flatMap((run) => (run.atMs === undefined ? [] : [run.atMs / 1000]))),
          },
        ]
      }),
  )
}

describe('E8, the catches', () => {
  const runs: CatchRun[] = []
  const startedAt = new Date().toISOString()

  async function keep(run: CatchRun): Promise<void> {
    runs.push(run)
    const report = { commit: process.env.E8_COMMIT, startedAt, seeds, runs, perBug: summaryOf(runs) }
    await writeFile(join(results, 'catches.json'), `${JSON.stringify(report, null, 2)}\n`)
  }

  it.each(planned)('runs $bug from seed $seed', async ({ bug, seed, planted }) => {
    const capMs = e8CapMs(planted)
    let run: CatchRun
    try {
      const { history, outcome } = await runCatch(await aMigratedDatabase(), schema, seed, planted, capMs)
      run = recorded(bug, seed, capMs, history, outcome)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await keep({ bug, seed, capMs, outcome: 'error', by: undefined, atMs: undefined, operations: 0, message })
      throw error
    }
    await keep(run)
    console.info(
      `${bug} from seed ${String(seed)}: ${run.outcome} after ${String(run.atMs ?? capMs)} ms and ${String(run.operations)} operations by ${run.by ?? 'nothing'}`,
    )

    expect(run.outcome).not.toBe('failed')
    expect(run.operations).toBeGreaterThan(0)
  })
})
