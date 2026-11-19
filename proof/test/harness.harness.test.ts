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
import { runHarness } from '../src/harness.ts'
import { serialize } from '../src/history.ts'
import { judgeCatch, type Symptom, settledPart, verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const catches: { bug: PlantedBug; capSeconds: number; deadlineMs: number; symptom?: Symptom }[] = [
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

const cleanRuns: { groupMode: GroupMode; seconds: number; notApplying: string[] }[] = [
  { groupMode: 'index', seconds: cleanRunSeconds, notApplying: ['cteAnswers'] },
  { groupMode: 'cte', seconds: 15, notApplying: ['indexAnswers', 'walksPastIndex', 'walksBelowIndex'] },
]

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
}

describe('the random harness', () => {
  it.each(cleanRuns)(
    'finds no violation in $seconds s with groups answered by $groupMode, with every coverage counter that applies above zero',
    async ({ groupMode, seconds, notApplying }) => {
      const seed = aSeed()
      const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: seconds * 1000, groupMode })

      const { violations, coverage } = verify(schema, history)

      console.info(
        `clean run of ${String(seconds)} s with ${groupMode} (seed ${String(seed)} picks the operations, the interleaving is the run's own): ${JSON.stringify(coverage)}`,
      )
      if (violations.length > 0) {
        const record = join(process.env.HARNESS_RECORDS ?? tmpdir(), `keymaker-harness-${groupMode}-${String(seed)}.json`)
        await writeFile(record, serialize(history))
        console.info(`the run's record is in ${record}, and pnpm proof:reverify ${record} checks it again`)
      }
      expect(violations.slice(0, 5)).toEqual([])
      for (const [counter, count] of Object.entries(coverage)) {
        if (notApplying.includes(counter)) expect(count, counter).toBe(0)
        else expect(count, counter).toBeGreaterThan(0)
      }
    },
  )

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

  it.each(catches)('catches $bug from a fresh seed', async ({ bug, capSeconds, deadlineMs, symptom = 'violation' }) => {
    const seed = aSeed()
    const history = await runHarness({
      url: await aMigratedDatabase(),
      schema,
      seed,
      durationMs: capSeconds * 1000,
      bugs: [bug],
      deadlineMs,
      stopWhen: (sofar) => judgeCatch(verify(schema, settledPart(sofar)).violations, symptom).kind !== 'missed',
    })

    const outcome = judgeCatch(verify(schema, history).violations, symptom)

    if (outcome.kind !== 'missed') {
      const what = outcome.kind === 'caught' ? 'first caught' : 'a harness failure'
      const by = outcome.by.kind === 'wrong' ? outcome.by.property : outcome.by.code
      console.info(`${bug}: ${what} after ${String(Math.round(outcome.by.at - history.startedAt))} ms by ${by}: ${outcome.by.message}`)
    }
    expect(outcome, bug).toMatchObject({ kind: 'caught' })
  })
})
