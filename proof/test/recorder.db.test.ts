import { readFileSync } from 'node:fs'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { queryRows } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase, tuple } from '@keymaker/service/test-support/stores'
import { until } from '@keymaker/service/test-support/until'
import type { Update } from '@keymaker/service/store/tuples'
import { describe, expect, it } from 'vitest'
import { Recorder } from '../src/recorder.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))

describe('the recorder', () => {
  it('closes its connections when it cannot write the world, so a run fails instead of hanging', async () => {
    const url = await aMigratedDatabase()
    const twice: Update = { op: 'touch', tuple: tuple('document:roadmap#viewer@user:bob') }

    await expect(Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), world: [twice, twice] })).rejects.toThrow()
    await until(
      async () => (await queryRows(url, 'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')).length === 0,
      'the recorder to close its connections',
    )
  })

  it("refuses clients over HTTP with a deadline other than the service's, since the served app's lookups and expands keep the service's", async () => {
    const url = await aMigratedDatabase()

    await expect(
      Recorder.start(url, schema, { bugs: [], quantumMs: 3_600_000, delay: () => Promise.resolve(false), deadlineMs: 500, overHttp: [0] }),
    ).rejects.toThrow(
      `clients over HTTP reach the served app's lookups and expands, which keep the service's ${String(checkDeadlineMs)} ms deadline, so a run with them can't take a deadline of 500 ms`,
    )
  })
})
