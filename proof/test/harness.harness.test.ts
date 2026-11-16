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
import { serialize } from '../src/history.ts'
import { verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const catchRunSeconds: Partial<Record<PlantedBug, number>> = { 'cut-cached': 30 }

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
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

  it.each<PlantedBug>(['sequence-revision', 'quantize-ignores-zookie', 'cache-no-revision', 'read-cache-no-revision', 'cut-cached'])(
    'catches %s from a fresh seed',
    async (bug) => {
      const seed = aSeed()
      const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: (catchRunSeconds[bug] ?? 10) * 1000, bugs: [bug] })

      const [first] = verify(schema, history).violations

      expect(first, bug).toBeDefined()
      if (first) console.info(`${bug}: first caught after ${String(Math.round(first.at - history.startedAt))} ms: ${first.message}`)
    },
  )
})
