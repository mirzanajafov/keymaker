import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { runHarness } from '../src/harness.ts'
import { type History, serialize } from '../src/history.ts'
import { judgeCatch, type Symptom, verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const catches: { bug: PlantedBug; capSeconds: number; deadlineMs: number; symptom?: Symptom }[] = [
  { bug: 'sequence-revision', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'quantize-ignores-zookie', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'cache-no-revision', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'read-cache-no-revision', capSeconds: 10, deadlineMs: checkDeadlineMs },
  { bug: 'cut-cached', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-across-revisions', capSeconds: 20, deadlineMs: checkDeadlineMs },
  { bug: 'dedup-any-check', capSeconds: 10, deadlineMs: 500, symptom: 'check-deadline' },
  { bug: 'cut-shared', capSeconds: 40, deadlineMs: checkDeadlineMs },
  { bug: 'stale-index', capSeconds: 50, deadlineMs: checkDeadlineMs },
  { bug: 'index-delete-shortcut', capSeconds: 30, deadlineMs: checkDeadlineMs },
  { bug: 'gc-early', capSeconds: 130, deadlineMs: checkDeadlineMs },
  { bug: 'gc-past-index', capSeconds: 120, deadlineMs: checkDeadlineMs },
]
const settleMs = 1000

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
}

function settledPart(history: History): History {
  const latest = history.entries.at(-1)?.ackAt ?? history.startedAt
  return { ...history, entries: history.entries.filter((entry) => (entry.kind !== 'check' && entry.kind !== 'read') || entry.ackAt < latest - settleMs) }
}

describe('the random harness', () => {
  it(`finds no violation in ${String(cleanRunSeconds)} s, with every coverage counter above zero`, async () => {
    const seed = aSeed()
    const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: cleanRunSeconds * 1000 })

    const { violations, coverage } = verify(schema, history)

    console.info(
      `clean run of ${String(cleanRunSeconds)} s (seed ${String(seed)} picks the operations, the interleaving is the run's own): ${JSON.stringify(coverage)}`,
    )
    if (violations.length > 0) {
      const record = join(process.env.HARNESS_RECORDS ?? tmpdir(), `keymaker-harness-${String(seed)}.json`)
      await writeFile(record, serialize(history))
      console.info(`the run's record is in ${record}, and pnpm proof:reverify ${record} checks it again`)
    }
    expect(violations.slice(0, 5)).toEqual([])
    for (const [counter, count] of Object.entries(coverage)) expect(count, counter).toBeGreaterThan(0)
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
      console.info(`${bug}: ${what} after ${String(Math.round(outcome.by.at - history.startedAt))} ms: ${outcome.by.message}`)
    }
    expect(outcome, bug).toMatchObject({ kind: 'caught' })
  })
})
