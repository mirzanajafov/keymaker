import { readFileSync } from 'node:fs'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { DelayPoint, PlantedBug } from '@keymaker/service/planted/planted'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { queryRows, waitingOnLock } from '@keymaker/service/test-support/databases'
import { aHold } from '@keymaker/service/test-support/holds'
import { aMigratedDatabase, tuple } from '@keymaker/service/test-support/stores'
import { until } from '@keymaker/service/test-support/until'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'
import type { Revision, Update } from '@keymaker/service/store/tuples'
import { Watch } from '@keymaker/service/watch/watch'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Entry, History, Version } from '../src/history.ts'
import { type Delay, Recorder } from '../src/recorder.ts'
import { judgeCatch, verify } from '../src/verify.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const anHour = 3_600_000
const touch = (text: string): Update => ({ op: 'touch', tuple: tuple(text) })
const remove = (text: string): Update => ({ op: 'delete', tuple: tuple(text) })
const bob = { type: 'user', id: 'bob', relation: '' }
const bobViewsRoadmap = { objectType: 'document', objectId: 'roadmap', permission: 'view', subject: bob }

const teams = compileSchema(
  [
    'definition user {}',
    'definition team {',
    '  relation member: user',
    '}',
    'definition group {',
    '  relation member: user | group#member | team#member',
    '}',
  ].join('\n'),
)
const una = { type: 'user', id: 'una', relation: '' }
const aGroupCycle = [
  touch('group:aaa#member@group:bbb#member'),
  touch('group:bbb#member@group:aaa#member'),
  touch('group:aaa#member@team:ccc#member'),
  touch('team:ccc#member@user:una'),
]

async function aRecorder(
  url: string,
  bugs: readonly PlantedBug[],
  { delay = () => Promise.resolve(false), world = [] }: { delay?: Delay; world?: Update[] } = {},
): Promise<Recorder> {
  const recorder = await Recorder.start(url, schema, { bugs, quantumMs: anHour, delay, world })
  onTestFinished(() => recorder.close())
  return recorder
}

async function revisionOf(write: Promise<Revision | undefined>): Promise<Revision> {
  const revision = await write
  if (revision === undefined) throw new Error('a write the test depends on failed')
  return revision
}

async function versionOf(content: Promise<Version | undefined>): Promise<Version> {
  const version = await content
  if (!version) throw new Error('a content write the test depends on was refused')
  return version
}

describe('sequence-revision', () => {
  async function revokeWhileAnotherWriteCommits(bugs: readonly PlantedBug[]) {
    const url = await aMigratedDatabase()
    const revisionTaken = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let holdNext = false
    const recorder = await aRecorder(url, bugs, {
      delay: async (point) => {
        if (!holdNext || point !== 'write-after-revision') return false
        holdNext = false
        revisionTaken.resolve(undefined)
        await release.promise
        return true
      },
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
    const version = await versionOf(recorder.writeContent(4, 'roadmap', 'alice'))
    await recorder.check(5, bobViewsRoadmap, { mode: 'at_least_as_fresh', zookie: version.zookie }, version)

    return verify(schema, recorder.history())
  }

  it('finds nothing wrong when revisions come from the head row', async () => {
    const { violations, coverage } = await revokeWhileAnotherWriteCommits([])

    expect(violations).toEqual([])
    expect(coverage).toMatchObject({ checks: 3, newEnemyCases: 1 })
  })

  it('counts a revoke the database refuses, because the grant it revokes committed first at a higher revision, as its catch', async () => {
    const revisionTaken = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let holdNext = false
    const recorder = await aRecorder(await aMigratedDatabase(), ['sequence-revision'], {
      delay: async (point) => {
        if (!holdNext || point !== 'write-after-revision') return false
        holdNext = false
        revisionTaken.resolve(undefined)
        await release.promise
        return true
      },
    })

    await recorder.write(0, [touch('document:plans#viewer@user:carol')])
    holdNext = true
    const revoke = recorder.write(1, [remove('document:roadmap#viewer@user:bob')])
    await revisionTaken.promise
    await recorder.write(2, [touch('document:roadmap#viewer@user:bob')])
    release.resolve(undefined)
    await revoke
    const { violations } = verify(schema, recorder.history())

    expect(violations).toMatchObject([{ kind: 'failed', operation: 'write', code: 'violates_tuples_check' }])
    expect(judgeCatch(violations, 'tuples-check')).toMatchObject({ kind: 'caught' })
    expect(judgeCatch(violations, 'violation')).toMatchObject({ kind: 'failed' })
  })

  it('catches a snapshot that changes after it was answered and cached, and the new enemy it lets through, when revisions come from a sequence', async () => {
    const { violations } = await revokeWhileAnotherWriteCommits(['sequence-revision'])

    expect(violations.map(({ message }) => message)).toEqual([
      'client 3: document:roadmap#view@user:bob at 3 answered true, and the reference says false',
      'client 5: document:roadmap#view@user:bob at 3 answered true, and the reference says false',
      "client 5: new enemy: document:roadmap#view@user:bob saw the version written at 3, though revision 2 revoked it before that version's content check",
    ])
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
    const version = await versionOf(recorder.writeContent(2, 'roadmap', 'alice'))
    await recorder.check(3, bobViewsRoadmap, { mode: 'at_least_as_fresh', zookie: version.zookie }, version)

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

describe('cache-no-revision', () => {
  async function checkAgainAfterARevoke(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs)
    const granted = await revisionOf(recorder.write(0, [touch('document:roadmap#viewer@user:bob')]))
    await recorder.check(1, bobViewsRoadmap, { mode: 'at_exact_snapshot', zookie: granted })
    await recorder.write(2, [remove('document:roadmap#viewer@user:bob')])
    await recorder.check(3, bobViewsRoadmap, { mode: 'fully_consistent' })
    return verify(schema, recorder.history())
  }

  it('answers each snapshot for itself when the revision is in the key', async () => {
    const { violations, coverage } = await checkAgainAfterARevoke([])

    expect(violations).toEqual([])
    expect(coverage.answerCacheHits).toBe(0)
  })

  it('catches an answer cached at one snapshot served at a later one', async () => {
    const { violations } = await checkAgainAfterARevoke(['cache-no-revision'])

    expect(violations.map(({ message }) => message)).toEqual(['client 3: document:roadmap#view@user:bob at 2 answered true, and the reference says false'])
  })
})

describe('read-cache-no-revision', () => {
  async function anotherMemberAfterTheShareIsGone(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs)
    const shared = await revisionOf(
      recorder.write(0, [touch('document:roadmap#viewer@group:eng#member'), touch('group:eng#member@user:ann'), touch('group:eng#member@user:bob')]),
    )
    const ann = { ...bobViewsRoadmap, subject: { type: 'user', id: 'ann', relation: '' } }
    await recorder.check(1, ann, { mode: 'at_exact_snapshot', zookie: shared })
    await recorder.write(2, [remove('document:roadmap#viewer@group:eng#member')])
    await recorder.check(3, bobViewsRoadmap, { mode: 'fully_consistent' })
    return verify(schema, recorder.history())
  }

  it('reads the usersets again at a new snapshot when the revision is in the key', async () => {
    const { violations } = await anotherMemberAfterTheShareIsGone([])

    expect(violations).toEqual([])
  })

  it('catches another subject let in through a share read at an earlier snapshot', async () => {
    const { violations } = await anotherMemberAfterTheShareIsGone(['read-cache-no-revision'])

    expect(violations.map(({ message }) => message)).toEqual(['client 3: document:roadmap#view@user:bob at 2 answered true, and the reference says false'])
  })
})

describe('cut-cached', () => {
  async function bothSidesOfACycle(bugs: readonly PlantedBug[]) {
    const recorder = await Recorder.start(await aMigratedDatabase(), teams, { bugs, quantumMs: anHour, delay: () => Promise.resolve(false) })
    onTestFinished(() => recorder.close())
    const written = await revisionOf(recorder.write(0, aGroupCycle))
    await recorder.check(1, { objectType: 'group', objectId: 'aaa', permission: 'member', subject: una }, { mode: 'at_exact_snapshot', zookie: written })
    await recorder.check(2, { objectType: 'group', objectId: 'bbb', permission: 'member', subject: una }, { mode: 'at_exact_snapshot', zookie: written })
    return verify(teams, recorder.history())
  }

  it('leaves a denial a cut made out of the cache, so the other side of the cycle is walked', async () => {
    const { violations, coverage } = await bothSidesOfACycle([])

    expect(violations).toEqual([])
    expect(coverage.inexactAnswersNotCached).toBe(1)
  })

  it('catches a denial made under a cut, cached and served to the group that is really a member', async () => {
    const { violations } = await bothSidesOfACycle(['cut-cached'])

    expect(violations.map(({ message }) => message)).toEqual(['client 2: group:bbb#member@user:una at 1 answered false, and the reference says true'])
  })
})

describe('dedup-across-revisions', () => {
  async function aCheckAfterARevokeWhileOneFromBeforeIsInFlight(bugs: readonly PlantedBug[]) {
    const hold = aHold('between-miss-and-fill', 'document#view:roadmap')
    hold.arm()
    const recorder = await aRecorder(await aMigratedDatabase(), bugs, { delay: hold.pause })
    const granted = await revisionOf(recorder.write(0, [touch('document:roadmap#viewer@user:bob')]))
    const before = recorder.check(1, bobViewsRoadmap, { mode: 'at_exact_snapshot', zookie: granted })
    await hold.reached
    await recorder.write(2, [remove('document:roadmap#viewer@user:bob')])
    let afterDone = false
    const after = recorder.check(3, bobViewsRoadmap, { mode: 'fully_consistent' }).finally(() => {
      afterDone = true
    })
    await until(() => Promise.resolve(afterDone || recorder.history().cache.joinedAnswers > 0), 'the later check to finish or join')
    hold.release()
    await Promise.all([before, after])
    return verify(schema, recorder.history())
  }

  it('evaluates a check at a newer snapshot itself while the same question is in flight at an older one', async () => {
    const { violations, coverage } = await aCheckAfterARevokeWhileOneFromBeforeIsInFlight([])

    expect(violations).toEqual([])
    expect(coverage.joinedAnswers).toBe(0)
  })

  it('catches a check that joins an answer in flight at an older snapshot', async () => {
    const { violations } = await aCheckAfterARevokeWhileOneFromBeforeIsInFlight(['dedup-across-revisions'])

    expect(violations.map(({ message }) => message)).toEqual(['client 3: document:roadmap#view@user:bob at 2 answered true, and the reference says false'])
  })
})

describe('dedup-any-check', () => {
  async function aDocumentInTwoFoldersThatAreEachOthersParent(bugs: readonly PlantedBug[]) {
    const recorder = await Recorder.start(await aMigratedDatabase(), schema, { bugs, quantumMs: anHour, delay: () => Promise.resolve(false), deadlineMs: 500 })
    onTestFinished(() => recorder.close())
    const written = await revisionOf(
      recorder.write(0, [
        touch('document:roadmap#folder@folder:xxx'),
        touch('document:roadmap#folder@folder:yyy'),
        touch('folder:xxx#parent@folder:yyy'),
        touch('folder:yyy#parent@folder:xxx'),
      ]),
    )
    await recorder.check(1, bobViewsRoadmap, { mode: 'at_exact_snapshot', zookie: written })
    return verify(schema, recorder.history())
  }

  it('evaluates its own sub-questions itself, so a loop of folders answers no', async () => {
    const { violations, coverage } = await aDocumentInTwoFoldersThatAreEachOthersParent([])

    expect(violations).toEqual([])
    expect(coverage.joinsRefused).toBeGreaterThan(0)
  })

  it('catches a check that waits for its own sub-questions, as a deadline exceeded on a loop of folders', async () => {
    const { violations } = await aDocumentInTwoFoldersThatAreEachOthersParent(['dedup-any-check'])

    expect(violations.map(({ message }) => message)).toEqual(['client 1: a check failed with deadline_exceeded: the check ran past its 500 ms deadline'])
  })
})

describe('cut-shared', () => {
  async function aJoinerOfADenialMadeUnderACut(bugs: readonly PlantedBug[]) {
    const hold = aHold('between-miss-and-fill', 'group#member:bbb')
    hold.arm()
    const recorder = await Recorder.start(await aMigratedDatabase(), teams, { bugs, quantumMs: anHour, delay: hold.pause })
    onTestFinished(() => recorder.close())
    const written = await revisionOf(recorder.write(0, aGroupCycle))
    const outer = recorder.check(
      1,
      { objectType: 'group', objectId: 'aaa', permission: 'member', subject: una },
      { mode: 'at_exact_snapshot', zookie: written },
    )
    await hold.reached
    const inner = recorder.check(
      2,
      { objectType: 'group', objectId: 'bbb', permission: 'member', subject: una },
      { mode: 'at_exact_snapshot', zookie: written },
    )
    await until(() => Promise.resolve(recorder.history().cache.joinedAnswers > 0), 'the second check to join the first')
    hold.release()
    await Promise.all([outer, inner])
    return verify(teams, recorder.history())
  }

  it('evaluates a shared denial again when a cut above it made it inexact', async () => {
    const { violations, coverage } = await aJoinerOfADenialMadeUnderACut([])

    expect(violations).toEqual([])
    expect(coverage.inexactJoinsRedone).toBe(1)
  })

  it("catches a joiner that takes a denial made under its owner's cut", async () => {
    const { violations } = await aJoinerOfADenialMadeUnderACut(['cut-shared'])

    expect(violations.map(({ message }) => message)).toEqual(['client 2: group:bbb#member@user:una at 1 answered false, and the reference says true'])
  })
})

describe('stale-index', () => {
  async function aCheckWhileTheIndexIsBehindARevoke(bugs: readonly PlantedBug[]) {
    const behind = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let holdNext = false
    const recorder = await aRecorder(await aMigratedDatabase(), bugs, {
      world: [touch('document:roadmap#viewer@group:eng#member'), touch('group:eng#member@user:bob')],
      delay: async (point) => {
        if (!holdNext || point !== 'before-index-apply') return false
        holdNext = false
        behind.resolve(undefined)
        await release.promise
        return true
      },
    })
    holdNext = true
    await recorder.write(1, [remove('group:eng#member@user:bob')])
    await behind.promise
    await recorder.check(2, bobViewsRoadmap, { mode: 'fully_consistent' })
    release.resolve(undefined)
    return verify(schema, recorder.history())
  }

  it('walks the groups while the index is behind the snapshot', async () => {
    const { violations, coverage } = await aCheckWhileTheIndexIsBehindARevoke([])

    expect(violations).toEqual([])
    expect(coverage.walksPastIndex).toBeGreaterThan(0)
  })

  it('catches the index served for a snapshot it has not caught up to', async () => {
    const { violations } = await aCheckWhileTheIndexIsBehindARevoke(['stale-index'])

    expect(violations.map(({ message }) => message)).toEqual(['client 2: document:roadmap#view@user:bob at 2 answered true, and the reference says false'])
  })
})

describe('index-delete-shortcut', () => {
  async function aSubgroupRemovedFromTheMiddle(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs, {
      world: [
        touch('document:roadmap#viewer@group:eng#member'),
        touch('group:eng#member@group:backend#member'),
        touch('group:backend#member@group:infra#member'),
        touch('group:infra#member@user:bob'),
      ],
    })
    const removed = await revisionOf(recorder.write(1, [remove('group:eng#member@group:backend#member')]))
    await until(() => Promise.resolve(recorder.indexApplied >= removed), 'the index to apply the removal')
    await recorder.check(2, bobViewsRoadmap, { mode: 'fully_consistent' })
    return verify(schema, recorder.history())
  }

  it('recomputes the groups above a removed subgroup, so its subgroups go too', async () => {
    const { violations, coverage } = await aSubgroupRemovedFromTheMiddle([])

    expect(violations).toEqual([])
    expect(coverage.indexAnswers).toBeGreaterThan(0)
  })

  it('catches a removal that takes out only the subgroup itself', async () => {
    const { violations } = await aSubgroupRemovedFromTheMiddle(['index-delete-shortcut'])

    expect(violations.map(({ message }) => message)).toEqual(['client 2: document:roadmap#view@user:bob at 2 answered true, and the reference says false'])
  })
})

describe('gc-early', () => {
  async function aCheckHeldWhileItsRevokeIsSwept(bugs: readonly PlantedBug[]) {
    const hold = aHold('between-snapshot-and-evaluation')
    const recorder = await aRecorder(await aMigratedDatabase(), bugs, { world: [touch('document:roadmap#viewer@user:bob')], delay: hold.pause })
    hold.arm()
    const check = recorder.check(1, bobViewsRoadmap, { mode: 'fully_consistent' })
    await hold.reached
    const revoked = await revisionOf(recorder.write(2, [remove('document:roadmap#viewer@user:bob')]))
    await until(() => Promise.resolve(recorder.indexApplied >= revoked), 'the index to apply the revoke')
    await recorder.sweep()
    hold.release()
    await check
    return verify(schema, recorder.history())
  }

  it('never sweeps past a snapshot a check still holds', async () => {
    const { violations, coverage } = await aCheckHeldWhileItsRevokeIsSwept([])

    expect(violations).toEqual([])
    expect(coverage.sweepsHeldByInFlight).toBe(1)
  })

  it('catches a sweep that collects a revoke the held check still had to look past', async () => {
    const { violations } = await aCheckHeldWhileItsRevokeIsSwept(['gc-early'])

    expect(violations.map(({ message }) => message)).toEqual(['client 1: document:roadmap#view@user:bob at 1 answered false, and the reference says true'])
  })
})

describe('gc-past-index', () => {
  async function aRevokeSweptBeforeTheIndexReadsIt(bugs: readonly PlantedBug[]) {
    const hold = aHold('before-index-apply')
    const recorder = await aRecorder(await aMigratedDatabase(), bugs, {
      world: [touch('document:roadmap#viewer@group:eng#member'), touch('group:eng#member@user:bob')],
      delay: hold.pause,
    })
    hold.arm()
    await recorder.write(1, [touch('document:plans#viewer@user:ann')])
    await hold.reached
    const revoked = await revisionOf(recorder.write(1, [remove('group:eng#member@user:bob')]))
    await recorder.sweep()
    hold.release()
    await until(() => Promise.resolve(recorder.indexApplied >= revoked), 'the index to apply the revoke')
    await recorder.check(2, bobViewsRoadmap, { mode: 'fully_consistent' })
    return verify(schema, recorder.history())
  }

  it('never sweeps past the revision the index has applied', async () => {
    const { violations, coverage } = await aRevokeSweptBeforeTheIndexReadsIt([])

    expect(violations).toEqual([])
    expect(coverage.sweepsHeldByIndex).toBe(1)
  })

  it('catches a revoke swept before the index read it, which the index then keeps for good', async () => {
    const { violations } = await aRevokeSweptBeforeTheIndexReadsIt(['gc-past-index'])

    expect(violations.map(({ message }) => message)).toEqual(['client 2: document:roadmap#view@user:bob at 3 answered true, and the reference says false'])
  })
})

describe('expand-reuses-cut', () => {
  async function anExpandOfAPlanBannedThroughACycle(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs)
    const written = await revisionOf(
      recorder.write(0, [
        touch('document:plan#editor@group:a#member'),
        touch('document:plan#banned@group:b#member'),
        touch('group:a#member@user:alice'),
        touch('group:a#member@group:b#member'),
        touch('group:b#member@user:bob'),
        touch('group:b#member@group:a#member'),
      ]),
    )
    await recorder.expand(1, { objectType: 'document', objectId: 'plan', permission: 'edit' }, { mode: 'at_exact_snapshot', zookie: written })
    return verify(schema, recorder.history())
  }

  it('expands a node in full on every path where it is not its own ancestor', async () => {
    const { violations, coverage } = await anExpandOfAPlanBannedThroughACycle([])

    expect(violations).toEqual([])
    expect(coverage).toMatchObject({ expandsEvaluated: 1, expandsWithCycle: 1 })
  })

  it('catches a group expanded under a cut on the editors path and reused for the banned, which lets a banned member edit', async () => {
    const { violations } = await anExpandOfAPlanBannedThroughACycle(['expand-reuses-cut'])

    expect(violations.map(({ message }) => message)).toEqual([
      'client 1: an expand of document:plan#edit at 1 gives true for user:alice, and the reference says false',
    ])
  })
})

describe('lookup-unchecked', () => {
  async function bobsDocumentsWithOneBanned(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs)
    const written = await revisionOf(
      recorder.write(0, [touch('document:d1#viewer@user:bob'), touch('document:d2#viewer@user:bob'), touch('document:d2#banned@user:bob')]),
    )
    await recorder.lookup(1, { resourceType: 'document', permission: 'view', subject: bob }, { mode: 'at_exact_snapshot', zookie: written }, 3)
    return verify(schema, recorder.history())
  }

  it('leaves out a candidate the check refuses', async () => {
    const { violations, coverage } = await bobsDocumentsWithOneBanned([])

    expect(violations).toEqual([])
    expect(coverage.candidatesRefused).toBe(1)
  })

  it('catches a banned document returned because nothing checked the candidates', async () => {
    const { violations } = await bobsDocumentsWithOneBanned(['lookup-unchecked'])

    expect(violations.map(({ message }) => message)).toEqual([
      'client 1: a lookup of document#view for user:bob at 1 returned [d1, d2], and the reference has [d1]',
    ])
  })
})

describe('lookup-skips-usersets', () => {
  async function bobsDocumentsDirectAndThroughAGroup(bugs: readonly PlantedBug[]) {
    const recorder = await aRecorder(await aMigratedDatabase(), bugs)
    const written = await revisionOf(
      recorder.write(0, [touch('group:eng#member@user:bob'), touch('document:d1#viewer@group:eng#member'), touch('document:d2#viewer@user:bob')]),
    )
    await recorder.lookup(1, { resourceType: 'document', permission: 'view', subject: bob }, { mode: 'at_exact_snapshot', zookie: written }, 3)
    return verify(schema, recorder.history())
  }

  it('walks back through a group the subject is in', async () => {
    expect((await bobsDocumentsDirectAndThroughAGroup([])).violations).toEqual([])
  })

  it('catches a document shared with a group of the subject, missed by a walk that follows only plain subjects', async () => {
    const { violations } = await bobsDocumentsDirectAndThroughAGroup(['lookup-skips-usersets'])

    expect(violations.map(({ message }) => message)).toEqual([
      'client 1: a lookup of document#view for user:bob at 1 returned [d2], and the reference has [d1, d2]',
    ])
  })
})

describe('Expand and LookupResources through an intersection, an exclusion and a userset that names a permission', () => {
  const seniors = compileSchema(
    [
      'definition user {}',
      'definition team {',
      '  relation member: user',
      '  relation lead: user',
      '  permission senior = member & lead',
      '}',
      'definition doc {',
      '  relation reader: user | team#senior',
      '  relation blocked: user',
      '  permission read = reader - blocked',
      '}',
    ].join('\n'),
  )
  const asked = (id: string) => ({ resourceType: 'doc', permission: 'read', subject: { type: 'user', id, relation: '' } })

  async function readersOfThreeDocs(bugs: readonly PlantedBug[]) {
    const recorder = await Recorder.start(await aMigratedDatabase(), seniors, { bugs, quantumMs: anHour, delay: () => Promise.resolve(false) })
    onTestFinished(() => recorder.close())
    const written = await revisionOf(
      recorder.write(0, [
        touch('team:core#member@user:ann'),
        touch('team:core#lead@user:ann'),
        touch('team:core#member@user:bob'),
        touch('doc:plan#reader@team:core#senior'),
        touch('doc:memo#reader@user:bob'),
        touch('doc:memo#blocked@user:bob'),
        touch('doc:spec#reader@user:ann'),
        touch('doc:spec#blocked@user:cat'),
      ]),
    )
    const exact = { mode: 'at_exact_snapshot', zookie: written } as const
    for (const id of ['plan', 'memo', 'spec']) await recorder.expand(1, { objectType: 'doc', objectId: id, permission: 'read' }, exact)
    for (const id of ['ann', 'bob']) await recorder.lookup(2, asked(id), exact, 3)
    return { recorder, verdict: verify(seniors, recorder.history()) }
  }

  it('agrees with the reference on every tree and every page', async () => {
    const { recorder, verdict } = await readersOfThreeDocs([])

    expect(verdict.violations).toEqual([])
    expect(verdict.coverage).toMatchObject({ expandsEvaluated: 3, candidatesRefused: 2 })
    expect(recorder.entries.flatMap((entry) => (entry.kind === 'lookup' ? [entry.resourceIds] : []))).toEqual([['plan', 'spec'], []])
  })

  it('catches the candidates an exclusion or an intersection refuses when nothing checks them', async () => {
    const { verdict } = await readersOfThreeDocs(['lookup-unchecked'])

    expect(verdict.violations.map(({ message }) => message)).toEqual([
      'client 2: a lookup of doc#read for user:bob at 1 returned [memo, plan], and the reference has []',
    ])
  })

  it('catches a document reached only through a userset that names a permission, missed by a walk over plain subjects', async () => {
    const { verdict } = await readersOfThreeDocs(['lookup-skips-usersets'])

    expect(verdict.violations.map(({ message }) => message)).toEqual([
      'client 2: a lookup of doc#read for user:ann at 1 returned [spec], and the reference has [plan, spec]',
    ])
  })
})

describe('watch-head-read-late', () => {
  function aHistoryOf(entries: Entry[]): History {
    const cache = { answerHits: 0, readHits: 0, inexactRefused: 0, joinedAnswers: 0, joinsRefused: 0, inexactJoinsRedone: 0, joinedReads: 0 }
    return {
      startedAt: 0,
      entries,
      versions: [],
      pauses: [],
      quantumMs: anHour,
      clockSlackMs: 2,
      cache: { ...cache, indexAnswers: 0, walksPastIndex: 0, walksBelowIndex: 0 },
      gc: { sweeps: 0, horizonRaises: 0, rowsCollected: 0, heldByInFlight: 0, heldByIndex: 0 },
      lookup: { candidatesRefused: 0 },
    }
  }

  async function aWriteCommittedWhileTheWatchReads(bugs: readonly PlantedBug[]) {
    const rowsRead = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const planted = {
      bugs: new Set(bugs),
      pause: async (point: DelayPoint) => {
        if (point !== 'between-change-rows-and-head') return
        rowsRead.resolve(undefined)
        await release.promise
      },
    }
    const database = new Database(await aMigratedDatabase(), checkDeadlineMs)
    onTestFinished(() => database.close())
    const store = new TupleStore(database, planted)
    const watch = await Watch.start(store)
    onTestFinished(() => watch.stop())
    const entries: Entry[] = []
    const write = async (client: number, text: string) => {
      const sentAt = Date.now()
      const updates = [touch(text)]
      const revision = await store.write(updates)
      entries.push({ kind: 'write', id: client, client, sentAt, ackAt: Date.now(), updates, revision })
      return revision
    }

    const first = await write(1, 'document:roadmap#viewer@user:ann')
    const sentAt = Date.now()
    const watching = watch.changesAfter(first, 0)
    await Promise.race([rowsRead.promise, watching])
    await write(2, 'document:roadmap#viewer@user:bob')
    release.resolve(undefined)
    const { changes, through, woken } = await watching
    entries.push({ kind: 'watch', client: 3, sentAt, ackAt: Date.now(), after: first, next: through, changes, woken })
    return verify(schema, aHistoryOf(entries))
  }

  it('reads the rows and head in one snapshot, so whatever it says it covered it sent', async () => {
    expect((await aWriteCommittedWhileTheWatchReads([])).violations).toEqual([])
  })

  it("catches a write committed between reading the rows and head, by Watch's own check with no index involved", async () => {
    const { violations } = await aWriteCommittedWhileTheWatchReads(['watch-head-read-late'])

    expect(violations).toMatchObject([{ property: 'watch', message: 'client 3: a watch after 1 through 2 misses [2 create document:roadmap#viewer@user:bob]' }])
  })
})
