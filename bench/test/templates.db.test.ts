import { randomUUID } from 'node:crypto'
import { migrate } from '@keymaker/migrate'
import { createApp } from '@keymaker/service/bootstrap'
import { migrationsDirectory } from '@keymaker/service/store/migrations'
import { aConfig, anApp, call, serviceToken } from '@keymaker/service/test-support/apps'
import { adminUrl, queryRows } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it, onTestFinished } from 'vitest'
import { copyIntoTuples } from '../src/load.ts'
import { buildTemplate, cloneWorld, loadOrg, loadThroughService, type ServiceForLoading, templates } from '../src/templates.ts'
import { depthWorld, type OrgSizes, orgWorld } from '../src/worlds.ts'

const tinyOrg: OrgSizes = { users: 50, groups: 10, folders: 20, documents: 100 }

function aName(kind: string): string {
  return `keymaker_${kind}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

function dropAfterwards(name: string): void {
  onTestFinished(async () => {
    const [found] = await queryRows<{ datistemplate: boolean }>(adminUrl, `SELECT datistemplate FROM pg_database WHERE datname = '${name}'`)
    if (found?.datistemplate) await queryRows(adminUrl, `ALTER DATABASE ${name} WITH IS_TEMPLATE false`)
    if (found) await queryRows(adminUrl, `DROP DATABASE ${name}`)
  })
}

function anInProcessService(): ServiceForLoading & { startedOn: string[] } {
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  const startedOn: string[] = []
  return {
    startedOn,
    start: async ({ name, url }) => {
      startedOn.push(name)
      await migrate(url, { directory: migrationsDirectory })
      app = await createApp(aConfig(url))
      await app.listen({ port: 0, host: '127.0.0.1' })
      return app.getUrl()
    },
    stop: async () => {
      await app?.close()
    },
  }
}

async function databasesStartingWith(prefix: string): Promise<string[]> {
  const rows = await queryRows<{ datname: string }>(adminUrl, `SELECT datname FROM pg_database WHERE starts_with(datname, '${prefix}')`)
  return rows.map(({ datname }) => datname)
}

async function tuplesIn(url: string) {
  return queryRows<{ count: number; low: number; high: number }>(
    url,
    'SELECT count(*)::int AS count, min(created_rev)::int AS low, max(created_rev)::int AS high FROM tuples',
  )
}

describe('a world template', () => {
  it('is built once through a service on the database being built, frozen and analyzed, and cloned for every run', async () => {
    const template = aName('world')
    dropAfterwards(template)
    const service = anInProcessService()
    await buildTemplate(adminUrl, template, loadThroughService(service, serviceToken, depthWorld(3)))
    expect(service.startedOn).toEqual([`${template}_building`])
    expect((await templates(adminUrl)).find(({ name }) => name === template)?.bytes).toBeGreaterThan(0)

    for (const run of [aName('run'), aName('run')]) {
      dropAfterwards(run)
      const url = await cloneWorld(adminUrl, template, run)
      expect(await tuplesIn(url)).toEqual([{ count: 4, low: 1, high: 1 }])
      expect(await queryRows(url, "SELECT count(*) > 0 AS analyzed FROM pg_stats WHERE tablename = 'tuples'")).toEqual([{ analyzed: true }])
      expect(await queryRows(url, "SELECT relpages > 0 AND relallfrozen = relpages AS frozen FROM pg_class WHERE relname = 'tuples'")).toEqual([
        { frozen: true },
      ])
    }
    await expect(buildTemplate(adminUrl, template, () => Promise.resolve())).rejects.toThrow(`the template ${template} exists already`)
  })

  it('leaves nothing behind when its load fails, and refuses to clone a database that is not a finished template', async () => {
    const template = aName('world')
    dropAfterwards(template)
    dropAfterwards(`${template}_building`)
    const plain = aName('plain')
    dropAfterwards(plain)

    await expect(buildTemplate(adminUrl, template, () => Promise.reject(new Error('the load failed')))).rejects.toThrow('the load failed')
    expect(await databasesStartingWith(template)).toEqual([])
    await queryRows(adminUrl, `CREATE DATABASE ${plain}`)
    await expect(cloneWorld(adminUrl, plain, aName('run'))).rejects.toThrow(`${plain} is not a finished template`)
  })

  it('publishes a finished template in one rename, after cleaning up a build that died already locked as a template', async () => {
    const template = aName('world')
    const leftover = `${template}_building`
    dropAfterwards(template)
    dropAfterwards(leftover)
    await queryRows(adminUrl, `CREATE DATABASE ${leftover}`)
    await queryRows(adminUrl, `ALTER DATABASE ${leftover} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`)

    await buildTemplate(adminUrl, template, () => Promise.resolve())

    expect(await queryRows(adminUrl, `SELECT datname, datistemplate, datallowconn FROM pg_database WHERE starts_with(datname, '${template}')`)).toEqual([
      { datname: template, datistemplate: true, datallowconn: false },
    ])
  })

  it('holds org copied in at one revision, which a service on a clone answers from', async () => {
    const template = aName('world')
    dropAfterwards(template)
    await buildTemplate(adminUrl, template, ({ url }) => loadOrg(url, 3, tinyOrg))
    const run = aName('run')
    dropAfterwards(run)
    const url = await cloneWorld(adminUrl, template, run)
    const tuples = [...orgWorld(3, tinyOrg)]
    const owned = tuples.find(({ objectType, relation }) => objectType === 'document' && relation === 'owner')

    expect(await tuplesIn(url)).toEqual([{ count: tuples.length, low: 1, high: 1 }])
    expect(await queryRows(url, 'SELECT rev FROM revisions')).toEqual([{ rev: '1' }])
    const app = await anApp(url)
    expect(
      await call(app, '/v1/check', {
        resource: `document:${owned?.objectId ?? ''}`,
        permission: 'owner',
        subject: `user:${owned?.subjectId ?? ''}`,
        consistency: { mode: 'fully_consistent' },
      }),
    ).toMatchObject({ status: 200, body: { allowed: true } })
  })

  it('copies ids holding tabs, line breaks, backslashes and \\N exactly as they are', async () => {
    const url = await aMigratedDatabase()
    const objectId = 'a\tb\nc\rd\\e'

    await copyIntoTuples(url, [{ objectType: 'document', objectId, relation: 'viewer', subjectType: 'user', subjectId: '\\N', subjectRelation: '' }])

    expect(await queryRows(url, 'SELECT object_id, subject_id FROM tuples')).toEqual([{ object_id: objectId, subject_id: '\\N' }])
  })
})
