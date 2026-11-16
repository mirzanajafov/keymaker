import { describe, expect, it } from 'vitest'
import type { Checker } from '../src/check/checker.ts'
import type { Revision } from '../src/store/tuples.ts'
import { aChecker, flatten, question } from './support/checks.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'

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

    await expect(aChecker(url, undefined, 0).check(question('document:roadmap#view@user:bob'), head)).rejects.toMatchObject({ code: 'deadline_exceeded' })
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
