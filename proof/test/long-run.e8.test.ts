import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { runLong } from '../src/long-run.ts'
import { expectCoverage, notApplyingToTheIndex } from './coverage.ts'
import { positiveIntegerOf, required } from './e8.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const results = required('E8_RESULTS')
const seconds = positiveIntegerOf('E8_LONG_SECONDS', 14_400)
const seed = positiveIntegerOf('E8_LONG_SEED', 2001)
const finishAllowanceSeconds = 3600
const clients = { clientsInProcess: 8, clientsOverHttp: 2 }

describe('E8, the long run', () => {
  it(
    `runs 8 clients in process and 2 over HTTP for ${String(seconds)} s from seed ${String(seed)} with no violation and every coverage counter that applies above zero`,
    async () => {
      const records = join(results, 'records')
      await mkdir(records, { recursive: true })
      const { violations, coverage, operations, samples, clockReadings, longestSliceMs, peakBacklog, modelsRebuilt, finishMs, record } = await runLong({
        url: await aMigratedDatabase(),
        schema,
        seed,
        durationMs: seconds * 1000,
        record: join(records, `long-run-${String(seed)}.jsonl.gz`),
        ...clients,
      })
      const verifier = { longestSliceMs: Math.round(longestSliceMs), peakBacklog, modelsRebuilt, finishMs }
      const report = {
        commit: process.env.E8_COMMIT,
        seed,
        seconds,
        clients,
        operations,
        coverage,
        clockReadings,
        violations: { count: violations.length, first: violations.slice(0, 5) },
        samples,
        verifier,
        record,
      }
      await writeFile(join(results, 'long-run.json'), `${JSON.stringify(report, null, 2)}\n`)
      console.info(`long run of ${String(seconds)} s from seed ${String(seed)}: ${JSON.stringify({ operations, verifier, violations: violations.length })}`)

      expect(violations.slice(0, 5)).toEqual([])
      expectCoverage(coverage, notApplyingToTheIndex)
    },
    (seconds + finishAllowanceSeconds) * 1000,
  )
})
