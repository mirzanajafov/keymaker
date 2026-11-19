import { describe, expect, it } from 'vitest'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted, type Planted } from '../src/planted/planted.ts'
import type { Change, Revision, SubjectRef } from '../src/store/tuples.ts'
import { groupMembers } from './support/checks.ts'
import { Random } from './support/random.ts'
import { tuple } from './support/stores.ts'

const groupLike = [{ type: 'group', relation: 'member' }]
const user = (id: string): SubjectRef => ({ type: 'user', id, relation: '' })
const group = (id: string): SubjectRef => ({ type: 'group', id, relation: 'member' })
const created = (revision: number, text: string): Change => ({ revision: BigInt(revision), op: 'create', tuple: tuple(text) })
const deleted = (revision: number, text: string): Change => ({ revision: BigInt(revision), op: 'delete', tuple: tuple(text) })

function anIndex(texts: readonly string[], at = 1n, planted: Planted = nothingPlanted): GroupIndex {
  return new GroupIndex(groupLike, texts.map(tuple), at, planted)
}

function groupsHolding(index: GroupIndex, subject: SubjectRef, snapshot: Revision): string[] {
  return [...groupMembers(index).containing(['g0', 'g1', 'g2', 'g3', 'g4'], subject, snapshot)]
}

function nestingIn(texts: ReadonlySet<string>): Map<string, string[]> {
  const edges = new Map<string, string[]>()
  for (const text of texts) {
    const { objectId, subjectId, subjectRelation } = tuple(text)
    if (subjectRelation !== '') edges.set(objectId, [...(edges.get(objectId) ?? []), subjectId])
  }
  return edges
}

function inside(edges: ReadonlyMap<string, readonly string[]>, start: string): Set<string> {
  const seen = new Set<string>()
  const queue = [...(edges.get(start) ?? [])]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue
    seen.add(next)
    queue.push(...(edges.get(next) ?? []))
  }
  return seen
}

function walked(texts: ReadonlySet<string>, subject: SubjectRef): string[] {
  const edges = nestingIn(texts)
  const direct = new Set<string>()
  for (const text of texts) {
    const { objectId, subjectType, subjectId, subjectRelation } = tuple(text)
    if (subjectRelation === '' && subjectType === subject.type && subjectId === subject.id && subject.relation === '') direct.add(objectId)
  }
  const holds = (start: string) => {
    const groups = inside(edges, start)
    return subject.relation === '' ? direct.has(start) || [...groups].some((group) => direct.has(group)) : groups.has(subject.id)
  }
  return ['g0', 'g1', 'g2', 'g3', 'g4'].filter(holds)
}

function recounted(texts: ReadonlySet<string>): { memberships: number; descendantPairs: number } {
  const edges = nestingIn(texts)
  const memberships = [...texts].filter((text) => tuple(text).subjectRelation === '').length
  return { memberships, descendantPairs: [...edges.keys()].reduce((total, group) => total + inside(edges, group).size, 0) }
}

describe('the group index', () => {
  it('finds a user through nested groups, however deep', () => {
    const index = anIndex(['group:g0#member@group:g1#member', 'group:g1#member@group:g2#member', 'group:g2#member@group:g3#member', 'group:g3#member@user:una'])

    expect(groupsHolding(index, user('una'), 1n)).toEqual(['g0', 'g1', 'g2', 'g3'])
  })

  it('answers a group subject from the nesting alone', () => {
    const index = anIndex(['group:g0#member@group:g1#member', 'group:g1#member@group:g2#member'])

    expect(groupsHolding(index, group('g2'), 1n)).toEqual(['g0', 'g1'])
  })

  it('answers each snapshot from the version it had then', () => {
    const index = anIndex(['group:g0#member@group:g1#member'])
    index.apply([created(2, 'group:g1#member@user:una'), deleted(3, 'group:g0#member@group:g1#member')], 3n)

    expect([1n, 2n, 3n].map((snapshot) => groupsHolding(index, user('una'), snapshot))).toEqual([[], ['g0', 'g1'], ['g1']])
  })

  it('keeps a subgroup reached by another path when one path to it is removed', () => {
    const index = anIndex([
      'group:g0#member@group:g1#member',
      'group:g0#member@group:g2#member',
      'group:g1#member@group:g3#member',
      'group:g2#member@group:g3#member',
      'group:g3#member@user:una',
    ])
    index.apply([deleted(2, 'group:g1#member@group:g3#member')], 2n)

    expect(groupsHolding(index, user('una'), 2n)).toEqual(['g0', 'g2', 'g3'])
  })

  it('drops the subgroups of a removed subgroup, not only the subgroup itself', () => {
    const index = anIndex(['group:g0#member@group:g1#member', 'group:g1#member@group:g2#member', 'group:g2#member@user:una'])
    index.apply([deleted(2, 'group:g0#member@group:g1#member')], 2n)

    expect(groupsHolding(index, user('una'), 2n)).toEqual(['g1', 'g2'])
  })

  it('leaves the subgroups of a removed subgroup behind with the delete shortcut planted', () => {
    const shortcut: Planted = { bugs: new Set(['index-delete-shortcut']) }
    const index = anIndex(['group:g0#member@group:g1#member', 'group:g1#member@group:g2#member', 'group:g2#member@user:una'], 1n, shortcut)
    index.apply([deleted(2, 'group:g0#member@group:g1#member')], 2n)

    expect(groupsHolding(index, user('una'), 2n)).toEqual(['g0', 'g1', 'g2'])
  })

  it('times each change it applies by its kind, and leaves out changes to relations it does not hold', () => {
    const index = anIndex(['group:g0#member@group:g1#member'])
    index.apply(
      [
        created(2, 'group:g1#member@user:una'),
        deleted(3, 'group:g1#member@user:una'),
        created(4, 'group:g1#member@group:g2#member'),
        deleted(5, 'group:g0#member@group:g1#member'),
        created(6, 'document:plan#viewer@user:una'),
      ],
      6n,
    )

    const { member, nest, unnest } = index.applyTimes
    expect([member.snapshot().count, nest.snapshot().count, unnest.snapshot().count]).toEqual([2, 1, 1])
  })

  it('counts the memberships and descendant pairs it holds, and the older versions it keeps until they are pruned', () => {
    const index = anIndex(['group:g0#member@group:g1#member', 'group:g1#member@group:g2#member', 'group:g2#member@user:una'])

    expect(index.entries()).toEqual({ memberships: 1, descendantPairs: 3, history: 0 })
    index.apply([deleted(2, 'group:g1#member@group:g2#member')], 2n)
    expect(index.entries()).toEqual({ memberships: 1, descendantPairs: 1, history: 3 })
    index.prune(3n)
    expect(index.entries()).toEqual({ memberships: 1, descendantPairs: 1, history: 0 })
  })

  it('covers only the snapshots it has applied and still has history for', () => {
    const index = anIndex([], 5n)
    index.apply([], 8n)
    index.prune(6n)

    expect([5n, 6n, 8n, 9n].map((snapshot) => index.coverage(snapshot))).toEqual(['pruned', 'covered', 'covered', 'behind'])
  })

  it.each([1, 2, 3, 4, 5])(
    'agrees with a walk over the tuples at every revision of random history %i, built at the start, at that revision, or partway and then followed, and holds exactly what those tuples make',
    (seed) => {
      const random = new Random(seed)
      const live = new Set<string>()
      const history: { revision: Revision; change: Change; live: Set<string> }[] = []
      const index = anIndex([], 0n)
      for (let revision = 1; revision <= 60; revision += 1) {
        const text = random.chance(0.6)
          ? `group:${random.pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member@group:${random.pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member`
          : `group:${random.pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member@user:${random.pick(['u0', 'u1', 'u2'])}`
        const change = live.has(text) ? deleted(revision, text) : created(revision, text)
        if (change.op === 'create') live.add(text)
        else live.delete(text)
        index.apply([change], BigInt(revision))
        history.push({ revision: BigInt(revision), change, live: new Set(live) })
        const { memberships, descendantPairs } = index.entries()
        expect({ memberships, descendantPairs }, `what the index holds at ${String(revision)}`).toEqual(recounted(live))
      }
      const start = random.pick(history)
      const followed = anIndex([...start.live], start.revision)
      for (const { revision, change } of history) if (revision > start.revision) followed.apply([change], revision)

      for (const { revision: snapshot, live: texts } of history) {
        const fresh = anIndex([...texts], snapshot)
        for (const subject of [user('u0'), user('u1'), group('g2')]) {
          const expected = walked(texts, subject)
          const asked = `${subject.type}:${subject.id} at ${String(snapshot)}`
          expect(groupsHolding(index, subject, snapshot), asked).toEqual(expected)
          expect(groupsHolding(fresh, subject, snapshot), `a fresh build, ${asked}`).toEqual(expected)
          if (snapshot >= start.revision) expect(groupsHolding(followed, subject, snapshot), `built at ${String(start.revision)}, ${asked}`).toEqual(expected)
        }
      }
      const held = index.entries()
      index.prune(61n)
      expect(index.entries(), 'what the index holds once every older version is pruned').toEqual({ ...held, history: 0 })
    },
  )
})
