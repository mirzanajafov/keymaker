import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { Checker, TraceNode } from '../src/check/checker.ts'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import type { Revision } from '../src/store/tuples.ts'
import { aChecker, aCheckerWith, documentsSchema, flatten, question } from './support/checks.ts'
import { queryRows } from './support/databases.ts'
import { aMigratedDatabase, aStore, create, remove, tuple } from './support/stores.ts'
import { until } from './support/until.ts'

const company = [
  'group:eng#member@user:alice',
  'group:eng#member@group:eng-backend#member',
  'group:eng-backend#member@user:bob',
  'group:contractors#member@user:dana',
  'group:eng#member@user:dana',
  'folder:plans#owner@user:charlie',
  'folder:plans#viewer@group:eng#member',
  'folder:plans-2027#parent@folder:plans',
  'document:roadmap#folder@folder:plans-2027',
  'document:roadmap#banned@group:contractors#member',
  'document:notes#owner@user:dana',
  'document:notes#banned@user:dana',
]

const viewersThroughGroups = `definition user {}

definition group {
  relation member: user | group#member
}

definition document {
  relation viewer: user | group#member
  permission view = viewer
}
`

async function aWorld(tuples: readonly string[], source?: string): Promise<{ checker: Checker; head: Revision }> {
  const url = await aMigratedDatabase()
  const head = await aStore(url).write(tuples.map(create))
  return { checker: aChecker(url, source), head }
}

describe('checking a permission', () => {
  it.each([
    { check: 'document:roadmap#view@user:bob', allowed: true, why: 'bob is in eng-backend, inside eng, which views the parent folder' },
    { check: 'document:roadmap#view@user:alice', allowed: true, why: 'alice is in eng directly' },
    { check: 'document:roadmap#edit@user:charlie', allowed: true, why: 'charlie owns the parent folder, and owners edit' },
    { check: 'document:roadmap#view@user:charlie', allowed: true, why: 'edit implies view' },
    { check: 'document:roadmap#edit@user:alice', allowed: false, why: 'alice only views' },
    { check: 'document:roadmap#view@user:dana', allowed: false, why: 'dana is in eng, but also a contractor, and contractors are banned' },
    { check: 'document:notes#edit@user:dana', allowed: false, why: 'a banned owner is still banned' },
    { check: 'document:roadmap#view@user:erin', allowed: false, why: 'erin has no tuple at all' },
    { check: 'group:eng#member@group:eng-backend#member', allowed: true, why: 'a userset is a subject too' },
  ])('answers $allowed for $check: $why', async ({ check, allowed }) => {
    const { checker, head } = await aWorld(company)

    expect((await checker.check(question(check), head)).allowed).toBe(allowed)
  })

  it('answers for the snapshot it is given', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const granted = await store.write([create('document:roadmap#viewer@user:bob')])
    const revoked = await store.write([remove('document:roadmap#viewer@user:bob')])
    const checker = aChecker(url)

    expect((await checker.check(question('document:roadmap#view@user:bob'), granted)).allowed).toBe(true)
    expect((await checker.check(question('document:roadmap#view@user:bob'), revoked)).allowed).toBe(false)
  })

  it('needs every part of an intersection', async () => {
    const schema = 'definition user {}\ndefinition document {\n  relation viewer: user\n  relation staff: user\n  permission view = viewer & staff\n}'
    const { checker, head } = await aWorld(['document:roadmap#viewer@user:bob', 'document:roadmap#staff@user:bob', 'document:roadmap#viewer@user:erin'], schema)

    expect((await checker.check(question('document:roadmap#view@user:bob'), head)).allowed).toBe(true)
    expect((await checker.check(question('document:roadmap#view@user:erin'), head)).allowed).toBe(false)
  })

  it('refuses a permission the type does not have', async () => {
    const { checker, head } = await aWorld(company)

    await expect(checker.check(question('document:roadmap#share@user:bob'), head)).rejects.toMatchObject({
      code: 'invalid_argument',
      message: "type 'document' has no relation or permission 'share'",
    })
  })
})

describe('cycles and depth', () => {
  const groupsInACircle = [
    'group:aaa#member@group:bbb#member',
    'group:bbb#member@group:aaa#member',
    'group:aaa#member@group:ccc#member',
    'group:ccc#member@user:una',
  ]

  it.each([
    { check: 'group:aaa#member@user:una', allowed: true },
    { check: 'group:bbb#member@user:una', allowed: true },
    { check: 'group:aaa#member@user:vic', allowed: false },
  ])('answers $check with $allowed on groups that contain each other, without running out of depth', async ({ check, allowed }) => {
    const { checker, head } = await aWorld(groupsInACircle)

    expect((await checker.check(question(check), head)).allowed).toBe(allowed)
  })

  it('cuts a folder loop at the node it revisits and still finds the viewer on the other side', async () => {
    const { checker, head } = await aWorld([
      'folder:xxx#parent@folder:yyy',
      'folder:yyy#parent@folder:xxx',
      'folder:yyy#viewer@user:una',
      'document:roadmap#folder@folder:xxx',
    ])

    const allowedAnswer = await checker.check(question('document:roadmap#view@user:una'), head, { trace: true })
    const deniedAnswer = await checker.check(question('document:roadmap#view@user:vic'), head, { trace: true })

    expect(allowedAnswer.allowed).toBe(true)
    expect(deniedAnswer.allowed).toBe(false)
    expect(flatten(deniedAnswer.trace).flatMap(({ type, relation, cut }) => cut.map((id) => `${type}:${id}#${relation}`))).toContain('folder:xxx#view')
  })

  it('fails closed past 64 levels of nesting, and answers within them', async () => {
    const chain = (length: number) => [
      ...Array.from({ length }, (_, level) => `group:g${String(level)}#member@group:g${String(level + 1)}#member`),
      `group:g${String(length)}#member@user:una`,
    ]
    const deep = await aWorld(chain(70))
    const shallow = await aWorld(chain(30))

    await expect(deep.checker.check(question('group:g0#member@user:una'), deep.head)).rejects.toMatchObject({ code: 'depth_exceeded' })
    expect((await shallow.checker.check(question('group:g0#member@user:una'), shallow.head)).allowed).toBe(true)
  })

  it('fails closed with deadline_exceeded once the deadline passes', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))

    await expect(aChecker(url, documentsSchema, 0).check(question('document:roadmap#view@user:bob'), head)).rejects.toMatchObject({ code: 'deadline_exceeded' })
  })

  it('answers deadline_exceeded at the deadline while a slow read is still running, and leaves the read to stop at its statement timeout', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const { checker, reads, database } = aCheckerWith(url, { deadlineMs: 50, statementTimeoutMs: 1000 })
    const holding = reads.holding.bind(reads)
    vi.spyOn(reads, 'holding').mockImplementation(async (...asked) => {
      await database.query('SELECT pg_sleep(10)')
      return holding(...asked)
    })
    const started = performance.now()

    await expect(checker.check(question('document:roadmap#view@user:bob'), head)).rejects.toMatchObject({ code: 'deadline_exceeded' })
    expect(performance.now() - started).toBeLessThan(500)
    await until(
      async () =>
        (
          await queryRows<{ running: string }>(
            url,
            "SELECT count(*) AS running FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query = 'SELECT pg_sleep(10)'",
          )
        )[0]?.running === '0',
      'the slow read to stop at its statement timeout',
      4000,
    )
  })
})

describe('the walk', () => {
  it('asks about every subgroup of a group in one step', async () => {
    const { checker, head } = await aWorld([
      'document:roadmap#viewer@group:all#member',
      ...['ttt', 'uuu', 'vvv'].map((team) => `group:all#member@group:${team}#member`),
      'group:vvv#member@user:una',
    ])

    const { allowed, trace } = await checker.check(question('document:roadmap#view@user:una'), head, { trace: true })

    expect(allowed).toBe(true)
    expect(flatten(trace).find(({ type, objectIds }) => type === 'group' && objectIds.length > 1)).toMatchObject({
      relation: 'member',
      objectIds: expect.arrayContaining(['ttt', 'uuu', 'vvv']) as unknown,
      direct: ['vvv'],
    })
  })

  it('traces the path that answered, from the document through the folders to the group that holds the subject', async () => {
    const { checker, head } = await aWorld(company)

    const { trace } = await checker.check(question('document:roadmap#view@user:bob'), head, { trace: true })

    expect(trace).toMatchObject({ type: 'document', relation: 'view', objectIds: ['roadmap'], allowed: ['roadmap'] })
    const answered = flatten(trace).filter(({ direct }) => direct.length > 0)
    expect(answered.map(({ type, relation, direct }) => `${type}:${direct.join(',')}#${relation}`)).toEqual(['group:eng-backend#member'])
    expect(flatten(trace).every(({ ms }) => ms >= 0)).toBe(true)
  })
})

describe('stopping early', () => {
  const groupsOnly = [
    'definition user {}',
    'definition group {',
    '  relation member: user | group#member',
    '}',
    'definition document {',
    '  relation viewer: user | group#member',
    '  permission view = viewer',
    '}',
  ].join('\n')
  const foldersOnly = [
    'definition user {}',
    'definition folder {',
    '  relation parent: folder',
    '  relation viewer: user',
    '  permission view = viewer + parent->view',
    '}',
    'definition document {',
    '  relation folder: folder',
    '  permission view = folder->view',
    '}',
  ].join('\n')
  const twenty = Array.from({ length: 20 }, (_, n) => String(n).padStart(2, '0'))

  async function checkCounting(tuples: readonly string[], source: string, check: string) {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(tuples.map(create))
    const { checker, reads } = aCheckerWith(url, { source })
    const { allowed } = await checker.check(question(check), head)
    return { allowed, reads }
  }

  it('stops at the first subgroup that holds the subject instead of walking the other subgroups', async () => {
    const { allowed, reads } = await checkCounting(
      [
        'document:roadmap#viewer@group:all#member',
        ...twenty.flatMap((team) => [`group:all#member@group:t${team}#member`, `group:t${team}#member@group:s${team}#member`]),
        'group:t00#member@user:una',
      ],
      groupsOnly,
      'document:roadmap#view@user:una',
    )

    expect(allowed).toBe(true)
    expect(reads.queries).toBe(5)
  })

  it('stops at the first folder that allows the subject instead of following the other folders up', async () => {
    const { allowed, reads } = await checkCounting(
      [...twenty.flatMap((n) => [`document:roadmap#folder@folder:f${n}`, `folder:f${n}#parent@folder:p${n}`]), 'folder:f00#viewer@user:una'],
      foldersOnly,
      'document:roadmap#view@user:una',
    )

    expect(allowed).toBe(true)
    expect(reads.queries).toBe(2)
  })

  it('stops the sibling walks once one of them finds the subject', async () => {
    const chains = Array.from({ length: 10 }, (_, chain) => [
      `document:roadmap#viewer@group:c${String(chain)}l0#member`,
      ...Array.from({ length: 15 }, (_, level) => `group:c${String(chain)}l${String(level)}#member@group:c${String(chain)}l${String(level + 1)}#member`),
    ]).flat()
    const { allowed, reads } = await checkCounting([...chains, 'group:c0l1#member@user:una'], groupsOnly, 'document:roadmap#view@user:una')
    await sleep(300)

    expect(allowed).toBe(true)
    expect(reads.queries).toBeLessThan(60)
  })

  it('orders each node of the trace by type, relation and objects, not by the order the walk asked', async () => {
    const viewersThenEditors = groupsOnly.replace(
      '  relation viewer: user | group#member\n  permission view = viewer',
      '  relation viewer: user | group#member\n  relation editor: user | group#member\n  permission view = viewer + editor',
    )
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(
      ['www', 'vvv', 'uuu', 'ttt']
        .flatMap((team) => [
          `document:roadmap#viewer@group:${team}#member`,
          `document:roadmap#editor@group:${team}#member`,
          `group:${team}#member@group:${team}sub#member`,
        ])
        .map(create),
    )
    const order = ({ type, relation, objectIds }: TraceNode) => `${type}#${relation}:${objectIds.join(',')}`

    const { allowed, trace } = await aChecker(url, viewersThenEditors).check(question('document:roadmap#view@user:una'), head, { trace: true })

    expect(allowed).toBe(false)
    expect(flatten(trace).filter(({ children }) => children.length > 1)).not.toEqual([])
    for (const node of flatten(trace)) {
      expect(node.objectIds).toEqual(node.objectIds.toSorted())
      expect(node.children.map(order)).toEqual(node.children.map(order).toSorted())
    }
  })
})

describe('the caches', () => {
  it('answers a repeated check from the answer cache, without a query', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const { checker, reads } = aCheckerWith(url)

    expect((await checker.check(question('document:roadmap#view@user:bob'), head)).allowed).toBe(true)
    const queriesTheFirstTime = reads.queries
    const again = await checker.check(question('document:roadmap#view@user:bob'), head)

    expect(queriesTheFirstTime).toBeGreaterThan(0)
    expect(reads.queries).toBe(queriesTheFirstTime)
    expect(again.allowed).toBe(true)
  })

  it('walks a traced check even when its answer is cached, and marks the reads the cache gave it', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const checker = aChecker(url)
    await checker.check(question('document:roadmap#view@user:bob'), head)

    const { allowed, trace } = await checker.check(question('document:roadmap#view@user:bob'), head, { trace: true })

    expect(allowed).toBe(true)
    expect(flatten(trace).flatMap(({ cached }) => cached)).toEqual([])
    expect(flatten(trace).find(({ type, relation }) => type === 'group' && relation === 'member')).toMatchObject({ direct: [] })
    expect(flatten(trace).flatMap(({ readCached }) => readCached).length).toBeGreaterThan(0)
  })

  it('shares the reads that do not depend on the subject between subjects', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const { checker } = aCheckerWith(url)

    await checker.check(question('document:roadmap#view@user:bob'), head)
    const before = checker.stats.readHits
    await checker.check(question('document:roadmap#view@user:alice'), head)

    expect(checker.stats.readHits).toBeGreaterThan(before)
  })

  it('never answers one snapshot from what it cached at another', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const granted = await store.write([create('document:roadmap#viewer@user:bob')])
    const checker = aChecker(url)
    await checker.check(question('document:roadmap#view@user:bob'), granted)

    const revoked = await store.write([remove('document:roadmap#viewer@user:bob')])

    expect((await checker.check(question('document:roadmap#view@user:bob'), revoked)).allowed).toBe(false)
    expect((await checker.check(question('document:roadmap#view@user:bob'), granted)).allowed).toBe(true)
  })

  it('leaves a denial a cut made out of the cache, so the group on the other side of the cycle still answers right', async () => {
    const teams =
      'definition user {}\ndefinition team {\n  relation member: user\n}\ndefinition group {\n  relation member: user | group#member | team#member\n}'
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(
      ['group:aaa#member@group:bbb#member', 'group:bbb#member@group:aaa#member', 'group:aaa#member@team:ccc#member', 'team:ccc#member@user:una'].map(create),
    )
    const { checker } = aCheckerWith(url, { source: teams })

    expect((await checker.check(question('group:aaa#member@user:una'), head)).allowed).toBe(true)
    expect(checker.stats.inexactRefused).toBe(1)
    expect((await checker.check(question('group:bbb#member@user:una'), head)).allowed).toBe(true)
  })
})

describe('deduplication', () => {
  it('answers identical checks that arrive together with the queries of one', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const alone = aCheckerWith(url)
    await alone.checker.check(question('document:roadmap#view@user:bob'), head)
    const { checker, reads } = aCheckerWith(url)

    const answers = await Promise.all([
      checker.check(question('document:roadmap#view@user:bob'), head),
      checker.check(question('document:roadmap#view@user:bob'), head),
    ])

    expect(answers.map(({ allowed }) => allowed)).toEqual([true, true])
    expect(reads.queries).toBe(alone.reads.queries)
    expect(checker.stats.joinedAnswers).toBe(1)
  })

  it('lets identical checks that arrive together each run their own queries when deduplication is off, and still caches their answers', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const alone = aCheckerWith(url)
    await alone.checker.check(question('document:roadmap#view@user:bob'), head)
    const { checker, reads } = aCheckerWith(url, { dedup: false })

    const answers = await Promise.all([
      checker.check(question('document:roadmap#view@user:bob'), head),
      checker.check(question('document:roadmap#view@user:bob'), head),
    ])
    const afterBoth = { queries: reads.queries, answerHits: checker.stats.answerHits }
    await checker.check(question('document:roadmap#view@user:bob'), head)

    expect(answers.map(({ allowed }) => allowed)).toEqual([true, true])
    expect(afterBoth.queries).toBeGreaterThan(alone.reads.queries)
    expect([checker.stats.joinedAnswers, checker.stats.joinedReads]).toEqual([0, 0])
    expect([reads.queries, checker.stats.answerHits]).toEqual([afterBoth.queries, afterBoth.answerHits + 1])
  })

  it('reports the answers and shared reads its caches hold, counting an empty list in the weight but not among the subjects, and what they evicted', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(['document:plan#viewer@group:eng#member', 'group:eng#member@user:bob'].map(create))
    const { checker } = aCheckerWith(url, { source: viewersThroughGroups })

    expect(checker.occupancy()).toEqual({
      answerEntries: 0,
      sharedReadEntries: 0,
      sharedReadSubjects: 0,
      sharedReadWeight: 0,
      answerEvictions: 0,
      sharedReadEvictions: 0,
    })
    await checker.check(question('document:plan#view@user:bob'), head)
    await checker.check(question('document:plan#view@user:carol'), head)

    expect(checker.occupancy()).toEqual({
      answerEntries: 6,
      sharedReadEntries: 2,
      sharedReadSubjects: 1,
      sharedReadWeight: 2,
      answerEvictions: 0,
      sharedReadEvictions: 0,
    })
  })

  it.each([
    { capacities: { answers: 4, sharedReads: 100 }, held: { answerEntries: 4, answerEvictions: 2, sharedReadEntries: 2, sharedReadEvictions: 0 } },
    { capacities: { answers: 100, sharedReads: 1 }, held: { answerEntries: 6, answerEvictions: 0, sharedReadEntries: 1, sharedReadEvictions: 1 } },
  ])(
    "counts each cache's evictions on its own, with room for $capacities.answers answers and $capacities.sharedReads shared reads",
    async ({ capacities, held }) => {
      const url = await aMigratedDatabase()
      const head = await aStore(url).write(['document:plan#viewer@group:eng#member', 'group:eng#member@user:bob'].map(create))
      const { checker } = aCheckerWith(url, { source: viewersThroughGroups, capacities })

      await checker.check(question('document:plan#view@user:bob'), head)
      await checker.check(question('document:plan#view@user:carol'), head)

      expect(checker.occupancy()).toMatchObject(held)
    },
  )

  it('walks a traced check itself while the same question is in flight', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const { checker } = aCheckerWith(url)

    const [, traced] = await Promise.all([
      checker.check(question('document:roadmap#view@user:bob'), head),
      checker.check(question('document:roadmap#view@user:bob'), head, { trace: true }),
    ])

    expect(traced.allowed).toBe(true)
    expect(flatten(traced.trace).flatMap(({ joined }) => joined)).toEqual([])
    expect(checker.stats.joinedAnswers).toBe(0)
  })
})

describe('exclusions over cycles', () => {
  const banThroughACycle = [
    'document:roadmap#viewer@user:bob',
    'document:roadmap#banned@group:aaa#member',
    'group:aaa#member@group:bbb#member',
    'group:bbb#member@group:aaa#member',
    'group:aaa#member@group:ccc#member',
    'group:ccc#member@group:ddd#member',
    'group:ddd#member@user:bob',
  ]

  it.each([
    ['the document first', ['document:roadmap#view@user:bob', 'group:bbb#member@user:bob']],
    ['the group first', ['group:bbb#member@user:bob', 'document:roadmap#view@user:bob']],
  ])('answers a ban through a group cycle the same from either root, with %s', async (_, order) => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(banThroughACycle.map(create))
    const checker = aChecker(url)

    const answers = new Map<string, boolean>()
    for (const asked of order) answers.set(asked, (await checker.check(question(asked), head)).allowed)

    expect(Object.fromEntries(answers)).toEqual({ 'document:roadmap#view@user:bob': false, 'group:bbb#member@user:bob': true })
  })
})

describe('the group index in a check', () => {
  const groupLike = compileSchema(documentsSchema).groupLike

  it('answers group membership from the index when it covers the snapshot, with the same answer as the walk and no walk below the group', async () => {
    const url = await aMigratedDatabase()
    const head = await aStore(url).write(company.map(create))
    const walking = aChecker(url)
    const { checker: indexed } = aCheckerWith(url, { groups: new GroupIndex(groupLike, company.map(tuple), head, nothingPlanted) })

    const walked = await walking.check(question('document:roadmap#view@user:bob'), head)
    const answered = await indexed.check(question('document:roadmap#view@user:bob'), head, { trace: true })

    const groupNodes = flatten(answered.trace).filter(({ type }) => type === 'group')
    expect(answered.allowed).toBe(walked.allowed)
    expect(groupNodes.map(({ index }) => index)).toContain('covered')
    expect(groupNodes.flatMap(({ children, direct }) => [...children, ...direct])).toEqual([])
    expect(indexed.stats.indexAnswers).toBeGreaterThan(0)
  })

  it('walks the groups when the index is behind the snapshot, and the trace says so', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const before = await store.write([create('folder:plans#viewer@group:eng#member'), create('group:eng#member@group:eng-backend#member')])
    const groups = new GroupIndex(groupLike, [tuple('group:eng#member@group:eng-backend#member')], before, nothingPlanted)
    const head = await store.write([create('group:eng-backend#member@user:bob')])
    const { checker } = aCheckerWith(url, { groups })

    const { allowed, trace } = await checker.check(question('folder:plans#view@user:bob'), head, { trace: true })

    expect(allowed).toBe(true)
    expect(
      flatten(trace)
        .filter(({ type }) => type === 'group')
        .map(({ index }) => index),
    ).toContain('behind')
    expect(checker.stats.walksPastIndex).toBeGreaterThan(0)
  })

  it('walks a snapshot older than the history the index still has, and the trace says it was pruned', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const before = await store.write([create('folder:plans#viewer@group:eng#member'), create('group:eng#member@user:bob')])
    const after = await store.write([remove('group:eng#member@user:bob')])
    const groups = new GroupIndex(groupLike, [tuple('folder:plans#viewer@group:eng#member')], after, nothingPlanted)
    const { checker } = aCheckerWith(url, { groups })

    const { allowed, trace } = await checker.check(question('folder:plans#view@user:bob'), before, { trace: true })

    expect(allowed).toBe(true)
    expect(
      flatten(trace)
        .filter(({ type }) => type === 'group')
        .map(({ index }) => index),
    ).toContain('pruned')
    expect(checker.stats).toMatchObject({ walksBelowIndex: 1, walksPastIndex: 0, indexAnswers: 0 })
  })

  it('answers nesting deeper than the depth limit from the index, and fails closed with depth_exceeded while it has to walk it', async () => {
    const url = await aMigratedDatabase()
    const chain = [
      ...Array.from({ length: 70 }, (_, level) => `group:c${String(level)}#member@group:c${String(level + 1)}#member`),
      'group:c70#member@user:bob',
    ]
    const head = await aStore(url).write(chain.map(create))
    const covering = aCheckerWith(url, { groups: new GroupIndex(groupLike, chain.map(tuple), head, nothingPlanted) }).checker
    const behind = aCheckerWith(url, { groups: new GroupIndex(groupLike, [], 0n, nothingPlanted) }).checker

    expect((await covering.check(question('group:c0#member@user:bob'), head)).allowed).toBe(true)
    await expect(behind.check(question('group:c0#member@user:bob'), head)).rejects.toMatchObject({ code: 'depth_exceeded' })
  })
})
