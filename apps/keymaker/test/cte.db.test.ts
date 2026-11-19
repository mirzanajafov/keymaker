import { describe, expect, it } from 'vitest'
import type { Checker } from '../src/check/checker.ts'
import type { GroupMode } from '../src/config.ts'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import type { Revision } from '../src/store/tuples.ts'
import { aCheckerWith, documentsSchema, flatten, question } from './support/checks.ts'
import { queryRows } from './support/databases.ts'
import { Random } from './support/random.ts'
import { aMigratedDatabase, aStore, create, remove, tuple } from './support/stores.ts'
import { until } from './support/until.ts'

const groupLike = compileSchema(documentsSchema).groupLike

function threeWays(url: string, live: readonly string[], head: Revision): Record<GroupMode, Checker> {
  return {
    index: aCheckerWith(url, { groups: new GroupIndex(groupLike, live.map(tuple), head, nothingPlanted) }).checker,
    walk: aCheckerWith(url, { groupMode: 'walk' }).checker,
    cte: aCheckerWith(url, { groupMode: 'cte' }).checker,
  }
}

async function answers(checkers: Record<GroupMode, Checker>, asked: string, at: Revision): Promise<Record<GroupMode, boolean>> {
  const ask = async (checker: Checker) => (await checker.check(question(asked), at)).allowed
  return { index: await ask(checkers.index), walk: await ask(checkers.walk), cte: await ask(checkers.cte) }
}

const everyWay = (allowed: boolean) => ({ index: allowed, walk: allowed, cte: allowed })

describe('group membership through a recursive CTE', () => {
  it.each([
    ['group:eng#member@user:bob', true],
    ['group:eng#member@user:charlie', false],
    ['group:eng#member@group:eng-backend#member', true],
    ['group:eng-backend#member@group:eng#member', false],
    ['group:a#member@user:erin', true],
    ['group:a#member@group:a#member', true],
    ['group:c#member@group:c#member', true],
    ['group:c#member@user:erin', false],
    ['document:cycle#view@user:erin', true],
    ['document:roadmap#view@user:bob', true],
    ['document:roadmap#view@user:dana', false],
  ] as const)('answers %s the way the walk and the index do', async (asked, allowed) => {
    const url = await aMigratedDatabase()
    const live = [
      'group:eng#member@group:eng-backend#member',
      'group:eng-backend#member@user:bob',
      'group:contractors#member@user:dana',
      'group:eng#member@user:dana',
      'folder:plans#viewer@group:eng#member',
      'document:roadmap#folder@folder:plans',
      'document:roadmap#banned@group:contractors#member',
      'group:a#member@group:b#member',
      'group:b#member@group:a#member',
      'group:b#member@user:erin',
      'group:c#member@group:c#member',
      'document:cycle#viewer@group:a#member',
    ]
    const head = await aStore(url).write(live.map(create))

    expect(await answers(threeWays(url, live, head), asked, head)).toEqual(everyWay(allowed))
  })

  it('answers each snapshot as it was, before and after an un-nesting mid-chain and a revoke', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const chain = ['group:top#member@group:mid#member', 'group:mid#member@group:low#member', 'group:low#member@user:ann', 'group:mid#member@user:ben']
    const nested = await store.write(chain.map(create))
    const unnested = await store.write([remove('group:mid#member@group:low#member')])
    const revoked = await store.write([remove('group:mid#member@user:ben')])
    const cte = aCheckerWith(url, { groupMode: 'cte' }).checker
    const walk = aCheckerWith(url, { groupMode: 'walk' }).checker

    for (const [at, ann, ben] of [
      [nested, true, true],
      [unnested, false, true],
      [revoked, false, false],
    ] as const) {
      for (const [asked, allowed] of [
        ['group:top#member@user:ann', ann],
        ['group:top#member@user:ben', ben],
      ] as const) {
        expect((await cte.check(question(asked), at)).allowed, `${asked} at ${String(at)}`).toBe(allowed)
        expect((await walk.check(question(asked), at)).allowed, `${asked} at ${String(at)}`).toBe(allowed)
      }
    }
  })

  it('keeps a member reached by a second path when the first is revoked', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const both = await store.write(
      ['group:top#member@group:left#member', 'group:top#member@group:right#member', 'group:left#member@user:cy', 'group:right#member@user:cy'].map(create),
    )
    const oneLeft = await store.write([remove('group:left#member@user:cy')])
    const none = await store.write([remove('group:right#member@user:cy')])
    const cte = aCheckerWith(url, { groupMode: 'cte' }).checker

    expect(await Promise.all([both, oneLeft, none].map(async (at) => (await cte.check(question('group:top#member@user:cy'), at)).allowed))).toEqual([
      true,
      true,
      false,
    ])
  })

  it('answers nesting deeper than the walk is allowed to go in one query, and marks the trace', async () => {
    const url = await aMigratedDatabase()
    const chain = [
      ...Array.from({ length: 70 }, (_, level) => `group:c${String(level)}#member@group:c${String(level + 1)}#member`),
      'group:c70#member@user:bob',
    ]
    const head = await aStore(url).write(chain.map(create))
    const { checker, reads } = aCheckerWith(url, { groupMode: 'cte' })
    const before = reads.queries

    const { allowed, trace } = await checker.check(question('group:c0#member@user:bob'), head, { trace: true })

    expect(allowed).toBe(true)
    expect(reads.queries - before).toBe(1)
    expect(flatten(trace).filter(({ cte }) => cte)).toHaveLength(1)
    expect(checker.stats.cteAnswers).toBe(1)
  })

  it('answers deadline_exceeded when the CTE runs past the check deadline, and leaves no query running', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write([create('group:g0#member@group:g1#member')])
    const levels = 50_000
    await queryRows(
      url,
      `INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev)
       SELECT 'group', 'g' || level, 'member', 'group', 'g' || (level + 1), 'member', ${String(head)} FROM generate_series(1, ${String(levels)}) AS level
       UNION ALL SELECT 'group', 'g${String(levels + 1)}', 'member', 'user', 'deep', '', ${String(head)}`,
    )
    const { checker } = aCheckerWith(url, { groupMode: 'cte', deadlineMs: 50, statementTimeoutMs: 50 })

    await expect(checker.check(question('group:g0#member@user:deep'), head)).rejects.toMatchObject({ code: 'deadline_exceeded' })
    await until(
      async () =>
        (
          await queryRows<{ running: string }>(
            url,
            "SELECT count(*) AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'WITH RECURSIVE containing%'",
          )
        )[0]?.running === '0',
      'the CTE to stop running',
      2000,
    )
  })

  it.each([1, 2, 3])('agrees with the walk at every revision of random group history %i', async (seed) => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const random = new Random(seed)
    const groups = ['g0', 'g1', 'g2', 'g3', 'g4']
    const live = new Set<string>()
    const revisions: Revision[] = []
    for (let step = 0; step < 40; step += 1) {
      const text = random.chance(0.6)
        ? `group:${random.pick(groups)}#member@group:${random.pick(groups)}#member`
        : `group:${random.pick(groups)}#member@user:${random.pick(['u0', 'u1', 'u2'])}`
      revisions.push(await store.write([live.has(text) ? remove(text) : create(text)]))
      if (live.has(text)) live.delete(text)
      else live.add(text)
    }
    const walk = aCheckerWith(url, { groupMode: 'walk' }).checker
    const cte = aCheckerWith(url, { groupMode: 'cte' }).checker

    for (const at of revisions) {
      for (const group of groups) {
        for (const subject of ['user:u0', 'user:u1', 'group:g2#member']) {
          const asked = `group:${group}#member@${subject}`
          expect((await cte.check(question(asked), at)).allowed, `${asked} at ${String(at)}`).toBe((await walk.check(question(asked), at)).allowed)
        }
      }
    }
  })
})
