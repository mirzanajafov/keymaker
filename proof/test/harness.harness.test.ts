import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { runHarness } from '../src/harness.ts'
import { type History, serialize } from '../src/history.ts'
import { verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const catchCapSeconds: [PlantedBug, number][] = [
  ['sequence-revision', 10],
  ['quantize-ignores-zookie', 10],
  ['cache-no-revision', 10],
  ['read-cache-no-revision', 10],
  ['cut-cached', 20],
  ['dedup-across-revisions', 10],
  ['dedup-any-check', 10],
  ['cut-shared', 20],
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

  it.each(catchCapSeconds)('catches %s from a fresh seed', async (bug, capSeconds) => {
    const seed = aSeed()
    const history = await runHarness({
      url: await aMigratedDatabase(),
      schema,
      seed,
      durationMs: capSeconds * 1000,
      bugs: [bug],
      stopWhen: (sofar) => verify(schema, settledPart(sofar)).violations.length > 0,
    })

    const [first] = verify(schema, history).violations

    expect(first, bug).toBeDefined()
    if (first) console.info(`${bug}: first caught after ${String(Math.round(first.at - history.startedAt))} ms: ${first.message}`)
  })
})
