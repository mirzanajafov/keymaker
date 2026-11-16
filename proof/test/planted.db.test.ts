import { readFileSync } from 'node:fs'
import type { PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { queryRows, waitingOnLock } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase, tuple } from '@keymaker/service/test-support/stores'
import { until } from '@keymaker/service/test-support/until'
import type { Update } from '@keymaker/service/store/tuples'
import { describe, expect, it, onTestFinished } from 'vitest'
import { type Delay, Recorder } from '../src/recorder.ts'
import { verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const anHour = 3_600_000
const touch = (text: string): Update => ({ op: 'touch', tuple: tuple(text) })
const remove = (text: string): Update => ({ op: 'delete', tuple: tuple(text) })
const bob = { type: 'user', id: 'bob', relation: '' }
const bobViewsRoadmap = { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: bob }

async function aRecorder(url: string, bugs: readonly PlantedBug[], delay: Delay = () => Promise.resolve(false)): Promise<Recorder> {
  const recorder = await Recorder.start(url, schema, { bugs, quantumMs: anHour, delay })
  onTestFinished(() => recorder.close())
  return recorder
}

describe('sequence-revision', () => {
  async function revokeWhileAnotherWriteCommits(bugs: readonly PlantedBug[]) {
    const url = await aMigratedDatabase()
    const revisionTaken = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let holdNext = false
    const recorder = await aRecorder(url, bugs, async () => {
      if (!holdNext) return false
      holdNext = false
      revisionTaken.resolve(undefined)
      await release.promise
      return true
    })
    await recorder.write(0, [touch('document:roadmap#viewer@user:bob'), touch('document:roadmap#owner@user:alice')])

    holdNext = true
    const revoke = recorder.write(1, [remove('document:roadmap#viewer@user:bob')])
    await revisionTaken.promise
    let unrelatedDone = false
    const unrelated = recorder.write(2, [touch('document:plans#viewer@user:carol')]).finally(() => {
      unrelatedDone = true
    })
    await until(async () => unrelatedDone || (await waitingOnLock(url)), 'the unrelated write to commit or wait on the head row')
    await recorder.check(3, bobViewsRoadmap, { mode: 'fully_consistent' })
    release.resolve(undefined)
    await Promise.all([revoke, unrelated])
    const version = await recorder.writeContent(4, 'roadmap', 'alice')
    if (version) await recorder.check(5, bobViewsRoadmap, { mode: 'at_least_as_fresh', zookie: version.zookie }, version)

    return verify(schema, recorder.history())
  }

  it('finds nothing wrong when revisions come from the head row', async () => {
    const { violations, coverage } = await revokeWhileAnotherWriteCommits([])

    expect(violations).toEqual([])
    expect(coverage).toMatchObject({ checks: 3, newEnemyCases: 1 })
  })

  it('catches a check whose snapshot changes after it was answered when revisions come from a sequence', async () => {
    const { violations } = await revokeWhileAnotherWriteCommits(['sequence-revision'])

    expect(violations.map(({ message }) => message)).toEqual(['client 3: document:roadmap#view@user:bob at 3 answered true, and the reference says false'])
  })
})

describe('quantize-ignores-zookie', () => {
  async function checkWithAZookieNewerThanTheWindow(bugs: readonly PlantedBug[]) {
    const url = await aMigratedDatabase()
    const recorder = await aRecorder(url, bugs)
    await recorder.write(0, [touch('document:roadmap#viewer@user:bob'), touch('document:roadmap#owner@user:alice')])
    await recorder.write(1, [remove('document:roadmap#viewer@user:bob')])
    await queryRows(
      url,
      "UPDATE revisions SET written_at = CASE rev WHEN 1 THEN clock_timestamp() - interval '2 hours' ELSE clock_timestamp() + interval '2 hours' END",
    )
    const version = await recorder.writeContent(2, 'roadmap', 'alice')
    if (version) await recorder.check(3, bobViewsRoadmap, { mode: 'at_least_as_fresh', zookie: version.zookie }, version)

    return verify(schema, recorder.history())
  }

  it('finds nothing wrong when the zookie lifts the snapshot above the window', async () => {
    const { violations, coverage } = await checkWithAZookieNewerThanTheWindow([])

    expect(violations).toEqual([])
    expect(coverage).toMatchObject({ checks: 2, zookieAboveWindow: 1, newEnemyCases: 1 })
  })

  it('catches a check answered at the window when its zookie is newer, as stale and as a new enemy', async () => {
    const { violations } = await checkWithAZookieNewerThanTheWindow(['quantize-ignores-zookie'])

    expect(violations.map(({ message }) => message)).toEqual([
      'client 3: document:roadmap#view@user:bob at 1 is older than its zookie 2',
      "client 3: new enemy: document:roadmap#view@user:bob saw the version written at 2, though revision 2 revoked it before that version's content check",
    ])
  })
})
