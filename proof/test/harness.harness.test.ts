import { readFileSync } from 'node:fs'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { describe, expect, it } from 'vitest'
import { runHarness } from '../src/harness.ts'
import { verify } from '../src/verify.ts'
import { aMigratedDatabase } from './support/databases.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const catchRunSeconds = 10

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
}

describe('the random harness', () => {
  it(`finds no violation in ${String(cleanRunSeconds)} s, with every coverage counter above zero`, async () => {
    const seed = aSeed()
    const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: cleanRunSeconds * 1000 })

    const { violations, coverage } = verify(schema, history)

    console.info(`clean run, seed ${String(seed)}, ${String(cleanRunSeconds)} s: ${JSON.stringify(coverage)}`)
    expect(violations.slice(0, 5), `seed ${String(seed)}`).toEqual([])
    for (const [counter, count] of Object.entries(coverage)) expect(count, `${counter}, seed ${String(seed)}`).toBeGreaterThan(0)
  })

  it.each<PlantedBug>(['sequence-revision', 'quantize-ignores-zookie'])('catches %s from a fresh seed', async (bug) => {
    const seed = aSeed()
    const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: catchRunSeconds * 1000, bugs: [bug] })

    const [first] = verify(schema, history).violations

    expect(first, `${bug}, seed ${String(seed)}`).toBeDefined()
    if (first) console.info(`${bug}, seed ${String(seed)}: first caught after ${String(Math.round(first.at - history.startedAt))} ms: ${first.message}`)
  })
})
