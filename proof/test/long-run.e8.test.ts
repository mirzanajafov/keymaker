import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { runHarness } from '../src/harness.ts'
import { type History, operationsSent, serialize } from '../src/history.ts'
import { verify } from '../src/verify.ts'
import { expectCoverage, notApplyingToTheIndex } from './coverage.ts'
import { positiveIntegerOf, required } from './e8.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const results = required('E8_RESULTS')
const seconds = positiveIntegerOf('E8_LONG_SECONDS', 14_400)
const seed = positiveIntegerOf('E8_LONG_SEED', 2001)
const verifyAllowanceSeconds = 3600
const clients = { clientsInProcess: 8, clientsOverHttp: 2 }
const sampleEveryMs = 60_000
const mib = 2 ** 20

interface HeapSample {
  atSeconds: number
  heapUsedMib: number
  rssMib: number
}

function aHeapSample(startedAt: number): HeapSample {
  const { heapUsed, rss } = process.memoryUsage()
  return { atSeconds: Math.round((performance.now() - startedAt) / 1000), heapUsedMib: Math.round(heapUsed / mib), rssMib: Math.round(rss / mib) }
}

function operationsByKind(history: History): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { kind } of operationsSent(history)) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

function sentByMinute(history: History): number[] {
  const counts = new Map<number, number>()
  for (const { sentAt } of operationsSent(history)) {
    const minute = Math.floor((sentAt - history.startedAt) / sampleEveryMs)
    counts.set(minute, (counts.get(minute) ?? 0) + 1)
  }
  return Array.from({ length: Math.max(-1, ...counts.keys()) + 1 }, (_, minute) => counts.get(minute) ?? 0)
}

describe('E8, the long run', () => {
  it(
    `runs 8 clients in process and 2 over HTTP for ${String(seconds)} s from seed ${String(seed)} with no violation and every coverage counter that applies above zero`,
    async () => {
      const startedAt = performance.now()
      const heap: HeapSample[] = [aHeapSample(startedAt)]
      const sampler = setInterval(() => heap.push(aHeapSample(startedAt)), sampleEveryMs)
      const history = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: seconds * 1000, ...clients }).finally(() => {
        clearInterval(sampler)
      })
      const beforeVerify = aHeapSample(startedAt)
      const verifyStartedAt = performance.now()
      const { violations, coverage } = verify(schema, history)
      const verifyMs = Math.round(performance.now() - verifyStartedAt)
      const afterVerify = aHeapSample(startedAt)
      const report = {
        commit: process.env.E8_COMMIT,
        seed,
        seconds,
        clients,
        operations: operationsByKind(history),
        sentByMinute: sentByMinute(history),
        coverage,
        clockReadings: history.clockReadings,
        violations: { count: violations.length, first: violations.slice(0, 5) },
        heap,
        verify: { ms: verifyMs, before: beforeVerify, after: afterVerify },
      }
      await writeFile(join(results, 'long-run.json'), `${JSON.stringify(report, null, 2)}\n`)
      console.info(
        `long run of ${String(seconds)} s from seed ${String(seed)}: ${JSON.stringify({ operations: report.operations, verifyMs, violations: violations.length })}`,
      )
      if (violations.length > 0) {
        const records = join(results, 'records')
        await mkdir(records, { recursive: true })
        await writeFile(join(records, `long-run-${String(seed)}.json`), serialize(history))
      }

      expect(violations.slice(0, 5)).toEqual([])
      expectCoverage(coverage, notApplyingToTheIndex)
    },
    (seconds + verifyAllowanceSeconds) * 1000,
  )
})
