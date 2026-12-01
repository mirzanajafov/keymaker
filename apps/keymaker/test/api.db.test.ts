import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adminUrl, queryRows } from '@keymaker/test-support/databases'
import { Logger } from '@nestjs/common'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Snapshots } from '../src/check/snapshots.ts'
import { decodeZookie, encodeZookie } from '../src/check/zookie.ts'
import { documentsSchemaFile } from '../src/schema/documents.ts'
import { anApp, call, getFrom, type Reply, serviceToken } from './support/apps.ts'
import { disconnectEveryone } from './support/databases.ts'
import { acceptedSchemas } from './support/schemas.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'
import { until } from './support/until.ts'

const fresh = (zookie: unknown) => ({ mode: 'at_least_as_fresh', zookie })
const writeOf = (...tuples: string[]) => ({ updates: tuples.map((tuple) => ({ op: 'touch', tuple })) })

async function anAppOnAnEmptyDatabase() {
  return anApp(await aMigratedDatabase())
}

async function aSchemaFile(source: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'keymaker-schema-'))
  onTestFinished(() => rm(directory, { recursive: true }))
  const file = join(directory, 'schema.zed')
  await writeFile(file, source)
  return file
}

describe('the HTTP API', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('answers health without a token, and refuses every call without the right one', async () => {
    const app = await anAppOnAnEmptyDatabase()

    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok' })
    for (const path of ['/v1/check', '/v1/write', '/v1/read', '/v1/expand', '/v1/lookup-resources']) {
      for (const token of [null, 'not-the-service-token-but-just-as-long']) {
        expect(await call(app, path, {}, token)).toEqual({ status: 401, body: { code: 'unauthenticated', message: 'a valid service token is required' } })
      }
    }
  })

  it('writes tuples, checks them at the snapshot a zookie asks for, and denies a revoked viewer content written after the revoke', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const granted = await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:bob', 'document:roadmap#owner@user:alice'))
    expect(granted.status).toBe(200)

    const bobAfterTheGrant = await call(app, '/v1/check', {
      resource: 'document:roadmap',
      permission: 'view',
      subject: 'user:bob',
      consistency: fresh(granted.body.writtenAt),
    })
    expect(bobAfterTheGrant).toMatchObject({ status: 200, body: { allowed: true, checkedAt: granted.body.writtenAt } })

    await call(app, '/v1/write', { updates: [{ op: 'delete', tuple: 'document:roadmap#viewer@user:bob' }] })
    const contentCheck = await call(app, '/v1/check', {
      resource: 'document:roadmap',
      permission: 'edit',
      subject: 'user:alice',
      consistency: { mode: 'fully_consistent' },
    })
    const bobOnTheNewContent = await call(app, '/v1/check', {
      resource: 'document:roadmap',
      permission: 'view',
      subject: 'user:bob',
      consistency: fresh(contentCheck.body.checkedAt),
    })

    expect(contentCheck.body.allowed).toBe(true)
    expect(decodeZookie(String(contentCheck.body.checkedAt))).toEqual({ epoch: 1, revision: 2n })
    expect(bobOnTheNewContent.body.allowed).toBe(false)
  })

  it('returns the trace when asked for it', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const { body } = await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:bob'))

    const answer = await call(app, '/v1/check', {
      resource: 'document:roadmap',
      permission: 'view',
      subject: 'user:bob',
      consistency: fresh(body.writtenAt),
      trace: true,
    })

    expect(answer.body.trace).toMatchObject({ type: 'document', relation: 'view', objectIds: ['roadmap'], allowed: ['roadmap'] })
  })

  it.each([
    { what: 'an empty update list', payload: { updates: [] }, message: 'updates must hold at least one update' },
    {
      what: 'more than 1,000 updates',
      payload: writeOf(...Array.from({ length: 1001 }, (_, n) => `document:d${String(n)}#viewer@user:bob`)),
      message: 'updates can hold at most 1000 items, got 1001',
    },
    {
      what: 'a tuple that does not parse',
      payload: writeOf('document:roadmap#viewer'),
      message: expect.stringMatching(/^tuple 'document:roadmap#viewer' must look like/) as unknown,
    },
    { what: 'an invalid name', payload: writeOf('Document:roadmap#viewer@user:bob'), message: "resource's type 'Document' is not a valid name" },
    { what: 'an invalid object id', payload: writeOf('document:road.map#viewer@user:bob'), message: "resource's id 'road.map' is not a valid object id" },
    { what: 'an unknown field', payload: { ...writeOf('document:roadmap#viewer@user:bob'), atomic: true }, message: "the write has an unknown field 'atomic'" },
    {
      what: 'an unknown op',
      payload: { updates: [{ op: 'upsert', tuple: 'document:roadmap#viewer@user:bob' }] },
      message: "update op 'upsert' isn't one of create, touch, delete",
    },
    {
      what: 'a tuple named twice',
      payload: writeOf('document:roadmap#viewer@user:bob', 'document:roadmap#viewer@user:bob'),
      message: 'tuple document:roadmap#viewer@user:bob is named more than once in one write',
    },
  ])('refuses a write with $what', async ({ payload, message }) => {
    const app = await anAppOnAnEmptyDatabase()

    expect(await call(app, '/v1/write', payload)).toEqual({ status: 400, body: { code: 'invalid_argument', message } })
  })

  it.each([
    {
      tuple: 'document:roadmap#view@user:bob',
      message: "document:roadmap#view@user:bob: 'document#view' is a permission, and tuples can only name a relation",
    },
    { tuple: 'document:roadmap#viewer@folder:plans', message: "document:roadmap#viewer@folder:plans: 'document#viewer' doesn't allow 'folder' as a subject" },
    {
      tuple: 'document:roadmap#viewer@group:eng#owner',
      message: "document:roadmap#viewer@group:eng#owner: 'document#viewer' doesn't allow 'group#owner' as a subject",
    },
    { tuple: 'invoice:march#viewer@user:bob', message: "invoice:march#viewer@user:bob: the schema has no type 'invoice'" },
  ])('refuses to write $tuple, which the schema does not allow', async ({ tuple, message }) => {
    const app = await anAppOnAnEmptyDatabase()

    expect(await call(app, '/v1/write', writeOf(tuple))).toEqual({ status: 400, body: { code: 'schema_violation', message } })
  })

  it('answers 409 for a tuple that already exists and 412 for a failed precondition', async () => {
    const app = await anAppOnAnEmptyDatabase()
    await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:bob'))

    expect(await call(app, '/v1/write', { updates: [{ op: 'create', tuple: 'document:roadmap#viewer@user:bob' }] })).toMatchObject({
      status: 409,
      body: { code: 'already_exists' },
    })
    expect(
      await call(app, '/v1/write', {
        ...writeOf('document:roadmap#editor@user:bob'),
        preconditions: [{ op: 'must_not_exist', filter: { objectType: 'document', objectId: 'roadmap', subjectId: 'bob' } }],
      }),
    ).toMatchObject({ status: 412, body: { code: 'precondition_failed' } })
  })

  it('refuses a zookie above head and a token that is not a zookie', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const question = { resource: 'document:roadmap', permission: 'view', subject: 'user:bob' }

    expect(await call(app, '/v1/check', { ...question, consistency: fresh(encodeZookie({ epoch: 1, revision: 5n })) })).toMatchObject({
      status: 400,
      body: { code: 'revision_from_future' },
    })
    expect(await call(app, '/v1/check', { ...question, consistency: fresh('not-a-zookie') })).toEqual({
      status: 400,
      body: { code: 'invalid_argument', message: "'not-a-zookie' is not a zookie" },
    })
  })

  it('refuses a cursor reused with a different filter', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const { body: written } = await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:ann', 'document:roadmap#viewer@user:bob'))
    const first = await call(app, '/v1/read', { filter: { objectType: 'document', objectId: 'roadmap' }, consistency: fresh(written.writtenAt), limit: 1 })

    expect(await call(app, '/v1/read', { filter: { objectType: 'document', objectId: 'plans' }, cursor: first.body.cursor, limit: 1 })).toEqual({
      status: 400,
      body: { code: 'invalid_argument', message: 'the cursor was made for a different filter' },
    })
  })

  it('pages a read from the snapshot of its first page, unchanged by later writes', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const { body: written } = await call(app, '/v1/write', writeOf(...['ann', 'bob', 'cat'].map((user) => `document:roadmap#viewer@user:${user}`)))
    const filter = { objectType: 'document', objectId: 'roadmap' }

    const first = await call(app, '/v1/read', { filter, consistency: fresh(written.writtenAt), limit: 2 })
    await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:abe'))
    const second = await call(app, '/v1/read', { filter, cursor: first.body.cursor, limit: 2 })

    expect(first.body).toMatchObject({ tuples: ['document:roadmap#viewer@user:ann', 'document:roadmap#viewer@user:bob'], readAt: written.writtenAt })
    expect(second.body).toEqual({ tuples: ['document:roadmap#viewer@user:cat'], readAt: written.writtenAt, cursor: null })
  })

  it('expands a permission at a snapshot into its tree', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const { body: written } = await call(app, '/v1/write', writeOf('group:eng#member@user:ann', 'group:eng#member@group:ops#member'))

    expect(await call(app, '/v1/expand', { resource: 'group:eng', permission: 'member', consistency: fresh(written.writtenAt) })).toEqual({
      status: 200,
      body: {
        tree: {
          kind: 'relation',
          object: 'group:eng',
          relation: 'member',
          subjects: ['user:ann'],
          usersets: [{ kind: 'relation', object: 'group:ops', relation: 'member', subjects: [], usersets: [] }],
        },
        truncated: false,
        expandedAt: written.writtenAt,
      },
    })
  })

  it('looks up resources a page at a time from the snapshot of the first page, unchanged by later writes', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const { body: written } = await call(app, '/v1/write', writeOf(...['d1', 'd2', 'd3'].map((id) => `document:${id}#viewer@user:bob`)))
    const question = { resourceType: 'document', permission: 'view', subject: 'user:bob' }

    const first = await call(app, '/v1/lookup-resources', { ...question, consistency: fresh(written.writtenAt), limit: 2 })
    await call(app, '/v1/write', writeOf('document:d0#viewer@user:bob', 'document:d4#viewer@user:bob'))
    const second = await call(app, '/v1/lookup-resources', { ...question, cursor: first.body.cursor, limit: 2 })

    expect(first.body).toMatchObject({ resourceIds: ['d1', 'd2'], lookedUpAt: written.writtenAt })
    expect(second.body).toEqual({ resourceIds: ['d3'], lookedUpAt: written.writtenAt, cursor: null })
    expect(await call(app, '/v1/lookup-resources', { ...question, permission: 'edit', cursor: first.body.cursor })).toEqual({
      status: 400,
      body: { code: 'invalid_argument', message: 'the cursor was made for a different question' },
    })
  })

  it('watches the changes after a zookie in whole revisions, and answers an empty long poll with the same zookie', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const zookieOf = ({ body }: Reply) => (typeof body.writtenAt === 'string' ? body.writtenAt : '')
    const first = zookieOf(await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:ann')))
    const second = zookieOf(
      await call(app, '/v1/write', {
        updates: [
          { op: 'delete', tuple: 'document:roadmap#viewer@user:ann' },
          { op: 'touch', tuple: 'document:roadmap#viewer@user:bob' },
        ],
      }),
    )
    const watch = async (query: string, token: string | null = serviceToken) => getFrom(app, `/v1/watch?${query}`, token)

    expect(await watch(`after=${first}`)).toEqual({
      status: 200,
      body: {
        changes: [
          { revision: second, op: 'delete', tuple: 'document:roadmap#viewer@user:ann' },
          { revision: second, op: 'create', tuple: 'document:roadmap#viewer@user:bob' },
        ],
        next: second,
      },
    })
    expect(await watch(`after=${second}&waitMs=50`)).toEqual({ status: 200, body: { changes: [], next: second } })
    expect(await watch(`after=${second}&waitMs=30001`)).toEqual({
      status: 400,
      body: { code: 'invalid_argument', message: 'waitMs must be an integer from 0 to 30000' },
    })
    expect((await watch(`after=${first}`, null)).status).toBe(401)
  })

  it('refuses a watch from below the GC horizon with 410, and one from a revision not yet written with 400', async () => {
    const url = await aMigratedDatabase()
    const app = await anApp(url)
    const { body } = await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:ann'))
    await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:bob'))
    await queryRows(url, 'UPDATE gc_horizon SET rev = 2')

    expect(await getFrom(app, `/v1/watch?after=${typeof body.writtenAt === 'string' ? body.writtenAt : ''}&waitMs=0`)).toEqual({
      status: 410,
      body: { code: 'revision_expired', message: 'changes after revision 1 may be gone, since the GC horizon is 2' },
    })
    expect(await getFrom(app, `/v1/watch?after=${encodeZookie({ epoch: 1, revision: 99n })}&waitMs=0`)).toMatchObject({
      status: 400,
      body: { code: 'revision_from_future' },
    })
  })

  it('lets go of the snapshot of a check or a read that fails, so a failure never holds garbage collection back', async () => {
    const url = await aMigratedDatabase()
    const app = await anApp(url)
    const chain = Array.from({ length: 70 }, (_, level) => `folder:c${String(level)}#parent@folder:c${String(level + 1)}`)
    await call(app, '/v1/write', writeOf(...chain, 'folder:c70#viewer@user:bob'))

    const check = await call(app, '/v1/check', { resource: 'folder:c0', permission: 'view', subject: 'user:bob', consistency: { mode: 'fully_consistent' } })
    await queryRows(url, 'ALTER TABLE tuples RENAME TO tuples_gone')
    const read = await call(app, '/v1/read', { filter: { objectType: 'folder' }, consistency: { mode: 'fully_consistent' } })

    expect([check.status, check.body.code, read.status]).toEqual([422, 'depth_exceeded', 500])
    expect(app.get(Snapshots).oldestHeld()).toBeUndefined()
  })

  it('answers 410 for a page whose snapshot garbage collection has passed', async () => {
    const url = await aMigratedDatabase()
    const app = await anApp(url, { quantumMs: 50, gcWindowMs: 100, gcSweepMs: 50 })
    const { body: written } = await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:ann', 'document:roadmap#viewer@user:bob'))
    const filter = { objectType: 'document', objectId: 'roadmap' }
    const first = await call(app, '/v1/read', { filter, consistency: fresh(written.writtenAt), limit: 1 })

    await call(app, '/v1/write', writeOf('document:roadmap#viewer@user:cat'))
    await until(async () => (await queryRows<{ rev: string }>(url, 'SELECT rev FROM gc_horizon'))[0]?.rev === '2', 'the horizon to pass the first page')

    expect(await call(app, '/v1/read', { filter, cursor: first.body.cursor, limit: 1 })).toEqual({
      status: 410,
      body: { code: 'revision_expired', message: 'revision 1 is below the GC horizon 2' },
    })
  })

  it.each([
    { what: 'a limit above 1,000', payload: { filter: { objectType: 'document' }, limit: 1001 }, message: 'limit must be an integer from 1 to 1000' },
    { what: 'a filter without a type', payload: { filter: { objectId: 'roadmap' } }, message: 'filter.objectType must be a string' },
    {
      what: 'a cursor and a consistency',
      payload: { filter: { objectType: 'document' }, cursor: 'eyJ9', consistency: { mode: 'fully_consistent' } },
      message: 'a read with a cursor reads the snapshot of the first page, so it takes no consistency',
    },
    { what: 'a cursor that does not decode', payload: { filter: { objectType: 'document' }, cursor: 'nope' }, message: "'nope' is not a cursor" },
  ])('refuses a read with $what', async ({ payload, message }) => {
    const app = await anAppOnAnEmptyDatabase()

    expect(await call(app, '/v1/read', payload)).toEqual({ status: 400, body: { code: 'invalid_argument', message } })
  })

  it('counts checks and what the caches and the index answered, and neither cache nor index once both are switched off', async () => {
    const url = await aMigratedDatabase()
    await aStore(url).write([
      create('group:eng#member@user:bob'),
      create('group:all#member@group:eng#member'),
      create('document:roadmap#viewer@group:all#member'),
    ])
    const bobViews = { resource: 'document:roadmap', permission: 'view', subject: 'user:bob', consistency: { mode: 'fully_consistent' } }
    const switchedOn = await anApp(url)
    const switchedOff = await anApp(url, { checkCaches: false, groupMode: 'walk' })

    for (const app of [switchedOn, switchedOff, switchedOn, switchedOff]) {
      expect(await call(app, '/v1/check', bobViews)).toMatchObject({ status: 200, body: { allowed: true } })
    }

    expect(await getFrom(switchedOn, '/internal/stats', null)).toMatchObject({ status: 401 })
    expect((await switchedOn.inject({ method: 'GET', url: '/internal/empty' })).statusCode).toBe(401)
    expect((await switchedOn.inject({ method: 'GET', url: '/internal/empty', headers: { authorization: `Bearer ${serviceToken}` } })).statusCode).toBe(204)
    expect(await getFrom(switchedOn, '/internal/stats')).toMatchObject({
      status: 200,
      body: { checks: { evaluation: { count: 2 }, cache: { answerHits: 1, indexAnswers: 1 } } },
    })
    const off = await getFrom(switchedOff, '/internal/stats')
    expect(off).toMatchObject({
      status: 200,
      body: { checks: { evaluation: { count: 2 }, cache: { answerHits: 0, readHits: 0, joinedReads: 0, indexAnswers: 0 } } },
    })
    expect(Object.keys(off.body)).toEqual(['checks', 'database', 'groupIndex', 'checkSnapshots', 'eventLoopDelay', 'cpuMicros', 'heapUsedBytes'])
  })

  it('holds no more answers than the configured answer cache allows', async () => {
    const url = await aMigratedDatabase()
    await aStore(url).write([create('document:roadmap#viewer@user:bob'), create('document:plans#viewer@user:bob')])
    const app = await anApp(url, { cacheCapacities: { answers: 1, sharedReads: 200_000 } })

    for (const resource of ['document:roadmap', 'document:plans']) {
      const check = { resource, permission: 'view', subject: 'user:bob', consistency: { mode: 'fully_consistent' } }
      expect(await call(app, '/v1/check', check)).toMatchObject({ status: 200, body: { allowed: true } })
    }

    expect(await getFrom(app, '/internal/stats')).toMatchObject({ status: 200, body: { checks: { occupancy: { answerEntries: 1 } } } })
  })

  it('holds no more shared-read weight than the configured cache allows, evicting to make room and storing nothing for a read wider than it', async () => {
    const url = await aMigratedDatabase()
    await aStore(url).write(
      [
        'document:plan#viewer@group:eng#member',
        'group:eng#member@user:bob',
        ...['ann', 'ben', 'cal'].map((name) => `document:wide#viewer@user:${name}`),
        ...['ops', 'qa', 'web'].map((name) => `document:wide#viewer@group:${name}#member`),
        ...['dev', 'ux'].map((name) => `document:pair#viewer@group:${name}#member`),
      ].map(create),
    )
    const app = await anApp(url, { schemaFile: await aSchemaFile(acceptedSchemas.viewersThroughGroups), cacheCapacities: { answers: 100_000, sharedReads: 2 } })
    const views = (resource: string, subject: string) => ({ resource, permission: 'view', subject, consistency: { mode: 'fully_consistent' } })

    expect(await call(app, '/v1/check', views('document:plan', 'user:bob'))).toMatchObject({ status: 200, body: { allowed: true } })
    const heldOnce = { body: { checks: { occupancy: { sharedReadEntries: 1, sharedReadSubjects: 1, sharedReadWeight: 1, sharedReadEvictions: 0 } } } }
    expect(await getFrom(app, '/internal/stats')).toMatchObject(heldOnce)

    expect(await call(app, '/v1/check', views('document:wide', 'user:dan'))).toMatchObject({ status: 200, body: { allowed: false } })
    expect(await getFrom(app, '/internal/stats')).toMatchObject(heldOnce)

    expect(await call(app, '/v1/check', views('document:pair', 'user:dan'))).toMatchObject({ status: 200, body: { allowed: false } })
    expect(await getFrom(app, '/internal/stats')).toMatchObject({
      body: { checks: { occupancy: { sharedReadEntries: 1, sharedReadSubjects: 2, sharedReadWeight: 2, sharedReadEvictions: 1 } } },
    })
  })

  it('answers 400 for a body that is not JSON', async () => {
    const app = await anAppOnAnEmptyDatabase()

    const response = await app.inject({
      method: 'POST',
      url: '/v1/check',
      payload: '{ not json',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-only-service-token-not-a-secret' },
    })

    expect(response.statusCode).toBe(400)
  })
})

describe('starting the service', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('refuses a schema file with errors, naming the file, line and column', async () => {
    const schemaFile = await aSchemaFile('definition user {}\ndefinition document {\n  relation viewer: usr\n}\n')
    const url = await aMigratedDatabase()
    onTestFinished(() => disconnectEveryone(url))

    await expect(anApp(url, { schemaFile })).rejects.toThrow(`${schemaFile}:3:20: unknown type 'usr'`)
  })

  it.each([
    { state: 'live', updates: [[create('document:roadmap#banned@user:dana')]] },
    { state: 'deleted but still in older snapshots', updates: [[create('document:roadmap#banned@user:dana')], [remove('document:roadmap#banned@user:dana')]] },
  ])('refuses to start when a $state tuple uses something the schema no longer allows', async ({ updates }) => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    for (const write of updates) await store.write(write)
    const schemaFile = await aSchemaFile(acceptedSchemas.oneViewer)
    onTestFinished(() => disconnectEveryone(url))

    await expect(anApp(url, { schemaFile })).rejects.toThrow(`stored tuples that ${schemaFile} doesn't allow:\ntype 'document' has no relation 'banned'`)
  })

  it('starts with the documents schema on an empty database', async () => {
    const app = await anApp(await aMigratedDatabase(), { schemaFile: documentsSchemaFile })

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200)
  })
})

describe('answers outside the calls', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('answers 404, 413 and 415 with the code that matches the status', async () => {
    const app = await anAppOnAnEmptyDatabase()
    const headers = { authorization: `Bearer ${serviceToken}` }

    const missing = await app.inject({ method: 'POST', url: '/v1/nothing', payload: '{}', headers: { ...headers, 'content-type': 'application/json' } })
    const tooLarge = await app.inject({
      method: 'POST',
      url: '/v1/write',
      payload: JSON.stringify({ updates: [], padding: 'x'.repeat(2 * 1024 * 1024) }),
      headers: { ...headers, 'content-type': 'application/json' },
    })
    const xml = await app.inject({ method: 'POST', url: '/v1/check', payload: '<check/>', headers: { ...headers, 'content-type': 'application/xml' } })

    expect([missing, tooLarge, xml].map((response) => [response.statusCode, response.json<{ code: string }>().code])).toEqual([
      [404, 'not_found'],
      [413, 'payload_too_large'],
      [415, 'unsupported_media_type'],
    ])
  })

  it('answers health from the database, and 503 once the database is gone', async () => {
    const url = await aMigratedDatabase()
    const app = await anApp(url)
    const name = new URL(url).pathname.slice(1)
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok' })

    await disconnectEveryone(url)
    await queryRows(adminUrl, `ALTER DATABASE ${name} RENAME TO ${name}_away`)
    onTestFinished(() => queryRows(adminUrl, `ALTER DATABASE ${name}_away RENAME TO ${name}`).then(() => undefined))
    const health = await app.inject({ method: 'GET', url: '/health' })

    expect(health.statusCode).toBe(503)
    expect(health.json()).toMatchObject({ code: 'unavailable', message: expect.stringMatching(/^the database is not reachable: /) as unknown })
  })
})
