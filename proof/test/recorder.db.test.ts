import { readFileSync } from 'node:fs'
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
})
