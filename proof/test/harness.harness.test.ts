import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { GroupMode } from '@keymaker/service/config'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { type HarnessRun, runHarness } from '../src/harness.ts'
import { type History, type Operation, serialize } from '../src/history.ts'
import { type CatchOutcome, type Coverage, judgeCatch, type Symptom, settledPart, type Verdict, verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
interface PlantedCatch {
  bug: PlantedBug
  capSeconds: number
  deadlineMs: number
  symptom?: Symptom
}

const catches: PlantedCatch[] = [
  { bug: 'sequence-revision', capSeconds: 10, deadlineMs: checkDeadlineMs, symptom: 'tuples-check' },
  { bug: 'quantize-ignores-zookie', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'cache-no-revision', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'read-cache-no-revision', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'cut-cached', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-across-revisions', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-any-check', capSeconds: 10, deadlineMs: 500, symptom: 'check-deadline' },
  { bug: 'cut-shared', capSeconds: 60, deadlineMs: checkDeadlineMs },
  { bug: 'stale-index', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'index-delete-shortcut', capSeconds: 30, deadlineMs: checkDeadlineMs },
  { bug: 'gc-early', capSeconds: 50, deadlineMs: checkDeadlineMs },
  { bug: 'gc-past-index', capSeconds: 30, deadlineMs: checkDeadlineMs },
  { bug: 'expand-reuses-cut', capSeconds: 260, deadlineMs: checkDeadlineMs },
  { bug: 'lookup-unchecked', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'lookup-skips-usersets', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'watch-head-read-late', capSeconds: 10, deadlineMs: checkDeadlineMs },
]

const notApplyingToTheIndex = ['cteAnswers']
const cleanRuns: { groupMode: GroupMode; seconds: number; notApplying: string[] }[] = [
  { groupMode: 'index', seconds: cleanRunSeconds, notApplying: notApplyingToTheIndex },
  { groupMode: 'cte', seconds: 15, notApplying: ['indexAnswers', 'walksPastIndex', 'walksBelowIndex'] },
]

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
}

const operationsOverHttp: Record<Operation, true> = { write: true, check: true, read: true, expand: true, lookup: true, watch: true }

async function aCleanRun(name: string, seconds: number, options: Pick<HarnessRun, 'groupMode' | 'clientsOverHttp'>): Promise<{ history: History } & Verdict> {
  const seed = aSeed()
  const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: seconds * 1000, ...options })
  const { violations, coverage } = verify(schema, history)
  console.info(
    `clean run of ${String(seconds)} s with ${name} (seed ${String(seed)} picks the operations, the interleaving is the run's own): ${JSON.stringify(coverage)}`,
  )
  if (violations.length > 0) {
    const record = join(process.env.HARNESS_RECORDS ?? tmpdir(), `keymaker-harness-${name.replaceAll(' ', '-')}-${String(seed)}.json`)
    await writeFile(record, serialize(history))
    console.info(`the run's record is in ${record}, and pnpm proof:reverify ${record} checks it again`)
  }
  return { history, violations, coverage }
}

function expectCoverage(coverage: Coverage, notApplying: readonly string[]): void {
  for (const [counter, count] of Object.entries(coverage)) {
    if (notApplying.includes(counter)) expect(count, counter).toBe(0)
    else expect(count, counter).toBeGreaterThan(0)
  }
}

async function aCatchRun(
  { bug, capSeconds, deadlineMs, symptom = 'violation' }: PlantedCatch,
  clients: Pick<HarnessRun, 'clientsInProcess' | 'clientsOverHttp'> = {},
): Promise<{ history: History; outcome: CatchOutcome }> {
  const history = await runHarness({
    url: await aMigratedDatabase(),
    schema,
    seed: aSeed(),
    durationMs: capSeconds * 1000,
    bugs: [bug],
    deadlineMs,
    stopWhen: (sofar) => judgeCatch(verify(schema, settledPart(sofar)).violations, symptom).kind !== 'missed',
    ...clients,
  })
  const outcome = judgeCatch(verify(schema, history).violations, symptom)
  if (outcome.kind !== 'missed') {
    const what = outcome.kind === 'caught' ? 'first caught' : 'a harness failure'
    const by = outcome.by.kind === 'wrong' ? outcome.by.property : outcome.by.code
    console.info(`${bug}: ${what} after ${String(Math.round(outcome.by.at - history.startedAt))} ms by ${by}: ${outcome.by.message}`)
  }
  return { history, outcome }
}

describe('the random harness', () => {
  it.each(cleanRuns)(
    'finds no violation in $seconds s with groups answered by $groupMode, with every coverage counter that applies above zero',
    async ({ groupMode, seconds, notApplying }) => {
      const { violations, coverage } = await aCleanRun(groupMode, seconds, { groupMode })

      expect(violations.slice(0, 5)).toEqual([])
      expectCoverage(coverage, notApplying)
    },
  )

  it('finds no violation in 15 s with 8 clients in process and 2 over HTTP, and verifies every kind of operation the HTTP clients sent', async () => {
    const { history, violations, coverage } = await aCleanRun('index and HTTP', 15, { clientsOverHttp: 2 })

    expect(violations.slice(0, 5)).toEqual([])
    expectCoverage(coverage, notApplyingToTheIndex)
    expect(history.overHttp).toEqual([8, 9])
    const sentOverHttp = history.entries.filter(({ client }) => history.overHttp.includes(client))
    for (const operation of Object.keys(operationsOverHttp)) expect(sentOverHttp.filter(({ kind }) => kind === operation).length, operation).toBeGreaterThan(0)
    const carriedInProcessOnly = history.entries.flatMap((entry): { client: number; kind: string; carried: boolean }[] => {
      if (entry.kind === 'check') return [{ client: entry.client, kind: entry.kind, carried: entry.chosenBy !== undefined }]
      if (entry.kind === 'watch') return [{ client: entry.client, kind: entry.kind, carried: entry.woken !== undefined }]
      return []
    })
    expect(carriedInProcessOnly.filter(({ client, carried }) => carried === history.overHttp.includes(client))).toEqual([])
  })

  it('stops a run whose stop check throws, and fails it with the reason', async () => {
    const url = await aMigratedDatabase()
    const started = performance.now()

    await expect(
      runHarness({
        url,
        schema,
        seed: aSeed(),
        durationMs: 60_000,
        stopWhen: () => {
          throw new Error('the verifier broke')
        },
      }),
    ).rejects.toThrow("the run's stop check failed: the verifier broke")
    expect(performance.now() - started).toBeLessThan(15_000)
  })

  it.each(catches)('catches $bug from a fresh seed', async (planted) => {
    const { outcome } = await aCatchRun(planted)

    expect(outcome, planted.bug).toMatchObject({ kind: 'caught' })
  })

  it('catches cache-no-revision with clients over HTTP alone, so a wrong answer that comes back over HTTP is seen', async () => {
    const { history, outcome } = await aCatchRun(
      { bug: 'cache-no-revision', capSeconds: 30, deadlineMs: checkDeadlineMs },
      { clientsInProcess: 0, clientsOverHttp: 4 },
    )

    expect(history.overHttp).toEqual([0, 1, 2, 3])
    const checks = history.entries.filter((entry) => entry.kind === 'check')
    expect(checks.length).toBeGreaterThan(0)
    expect(checks.filter(({ chosenBy }) => chosenBy !== undefined)).toEqual([])
    expect(outcome).toMatchObject({ kind: 'caught' })
  })
})
