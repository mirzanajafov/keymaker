import { randomUUID } from 'node:crypto'
import { createApp } from '@keymaker/service/bootstrap'
import { aConfig, anApp, call, serviceToken } from '@keymaker/service/test-support/apps'
import { adminUrl, queryRows } from '@keymaker/service/test-support/databases'
import { describe, expect, it, onTestFinished } from 'vitest'
import { loadThroughWrite } from '../src/load.ts'
import { buildTemplate, cloneWorld, loadOrg, templates } from '../src/templates.ts'
import { depthWorld, type OrgSizes, orgWorld, type SmallWorld } from '../src/worlds.ts'

const tinyOrg: OrgSizes = { users: 50, groups: 10, folders: 20, documents: 100 }

function aName(kind: string): string {
  return `keymaker_${kind}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

function dropAfterwards(name: string, { template = false } = {}): void {
  onTestFinished(async () => {
    if (template) await queryRows(adminUrl, `ALTER DATABASE ${name} WITH IS_TEMPLATE false`)
    await queryRows(adminUrl, `DROP DATABASE ${name}`)
  })
}

async function throughAService(url: string, { tuples }: SmallWorld): Promise<void> {
  const app = await createApp(aConfig(url))
  await app.listen({ port: 0, host: '127.0.0.1' })
  try {
    await loadThroughWrite(await app.getUrl(), serviceToken, tuples)
  } finally {
    await app.close()
  }
}

async function tuplesIn(url: string) {
  return queryRows<{ count: number; low: number; high: number }>(
    url,
    'SELECT count(*)::int AS count, min(created_rev)::int AS low, max(created_rev)::int AS high FROM tuples',
  )
}

describe('a world template', () => {
  it('is built once, through Write for a small world, and cloned for every run', async () => {
    const template = aName('world')
    await buildTemplate(adminUrl, template, (url) => throughAService(url, depthWorld(3)))
    dropAfterwards(template, { template: true })
    expect((await templates(adminUrl)).find(({ name }) => name === template)?.bytes).toBeGreaterThan(0)

    for (const run of [aName('run'), aName('run')]) {
      const url = await cloneWorld(adminUrl, template, run)
      dropAfterwards(run)
      expect(await tuplesIn(url)).toEqual([{ count: 4, low: 1, high: 1 }])
    }
    await expect(buildTemplate(adminUrl, template, () => Promise.resolve())).rejects.toThrow(`the template ${template} exists already`)
  })

  it('holds org copied in at one revision, which a service on a clone answers from', async () => {
    const template = aName('world')
    await buildTemplate(adminUrl, template, (url) => loadOrg(url, 3, tinyOrg))
    dropAfterwards(template, { template: true })
    const run = aName('run')
    const url = await cloneWorld(adminUrl, template, run)
    dropAfterwards(run)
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
})
