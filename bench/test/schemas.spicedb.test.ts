import { v1 } from '@authzed/authzed-node'
import { acceptedSchemas } from '@keymaker/service/test-support/schemas'
import { describe, expect, it } from 'vitest'
import { adminUrl, serviceToken, withCleanup, withLab } from '../src/lab.ts'
import { spiceDbClient } from '../src/spicedb.ts'
import { onAdmin } from '../src/templates.ts'

const conformanceDatabase = 'keymaker_spicedb_conformance'
const dropConformanceDatabase = () => onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${conformanceDatabase} WITH (FORCE)`)

describe('the schemas Keymaker accepts, read by SpiceDB', () => {
  it("are every one accepted by SpiceDB's own schema compiler", async () => {
    const refused = await withLab(async (lab) => {
      await dropConformanceDatabase()
      await onAdmin(adminUrl, `CREATE DATABASE ${conformanceDatabase}`)
      await lab.migrateSpiceDb(conformanceDatabase)
      await lab.startSpiceDb(conformanceDatabase)
      const client = spiceDbClient(serviceToken)
      return withCleanup(
        async () => {
          const reasons: string[] = []
          for (const [name, schema] of Object.entries(acceptedSchemas)) {
            await client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema })).catch((error: unknown) => {
              reasons.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
            })
          }
          return reasons
        },
        async () => {
          client.close()
          await lab.stopSpiceDb()
          await dropConformanceDatabase()
        },
      )
    })

    expect(refused).toEqual([])
  })
})
