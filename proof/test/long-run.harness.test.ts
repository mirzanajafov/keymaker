import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runLong } from '../src/long-run.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))

describe('the long run', () => {
  it("writes a sample to disk as it starts and another after its finish, each with the verifier's figures, and deletes a clean run's record", async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keymaker-long-run-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const record = join(directory, 'run.jsonl.gz')
    const samples = join(directory, 'samples.jsonl')

    const run = await runLong({ url: await aMigratedDatabase(), schema, seed: 7, durationMs: 3000, clientsInProcess: 2, record, samples, heapSnapshots: [] })
    const lines = (await readFile(samples, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))

    expect(run.violations).toEqual([])
    expect(run.record).toBeUndefined()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ operations: 0, held: 0, backlog: 0, peakHeld: 0 })
    expect(lines[1]).toMatchObject({ longestSliceMs: run.longestSliceMs, peakHeld: run.peakHeld, peakBacklog: run.peakBacklog })
    expect(run.samplesFailure).toBeUndefined()
  })

  it("carries on when it can't write its samples or a heap snapshot, and reports both beside a verdict that stands", async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keymaker-long-run-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const missing = join(directory, 'missing')

    const run = await runLong({
      url: await aMigratedDatabase(),
      schema,
      seed: 8,
      durationMs: 2000,
      clientsInProcess: 2,
      record: join(directory, 'run.jsonl.gz'),
      samples: join(missing, 'samples.jsonl'),
      heapSnapshots: [{ atMinute: 0, file: join(missing, 'heap-0.heapsnapshot') }],
    })

    expect(run.violations).toEqual([])
    expect(run.coverage.writes).toBeGreaterThan(0)
    expect(run.samplesFailure).toContain('ENOENT')
    expect(run.heapSnapshotFailures).toMatchObject([{ atMinute: 0, message: expect.stringContaining('ENOENT') as unknown }])
  })
})
