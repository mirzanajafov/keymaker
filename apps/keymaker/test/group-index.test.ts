import { describe, expect, it } from 'vitest'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted, type Planted } from '../src/planted/planted.ts'
import type { Change, Revision, SubjectRef } from '../src/store/tuples.ts'
import { groupMembers } from './support/checks.ts'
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

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

function walked(texts: ReadonlySet<string>, subject: SubjectRef): string[] {
  const edges = new Map<string, string[]>()
  const direct = new Set<string>()
  for (const text of texts) {
    const { objectId, subjectType, subjectId, subjectRelation } = tuple(text)
    if (subjectRelation === '') {
      if (subjectType === subject.type && subjectId === subject.id && subject.relation === '') direct.add(objectId)
    } else {
      edges.set(objectId, [...(edges.get(objectId) ?? []), subjectId])
    }
  }
  const holds = (start: string) => {
    const seen = new Set<string>()
    const queue = [...(edges.get(start) ?? [])]
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(...(edges.get(next) ?? []))
    }
    return subject.relation === '' ? direct.has(start) || [...seen].some((inside) => direct.has(inside)) : seen.has(subject.id)
  }
  return ['g0', 'g1', 'g2', 'g3', 'g4'].filter(holds)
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

  it('covers only the snapshots it has applied and still has history for', () => {
    const index = anIndex([], 5n)
    index.apply([], 8n)
    index.prune(6n)

    expect([5n, 6n, 8n, 9n].map((snapshot) => index.coverage(snapshot))).toEqual(['pruned', 'covered', 'covered', 'behind'])
  })

  it.each([1, 2, 3, 4, 5])(
    'agrees with a walk over the tuples at every revision of random history %i, built at the start, at that revision, or partway and then followed',
    (seed) => {
      const random = seeded(seed)
      const pick = <T>(items: readonly T[]): T => {
        const item = items[Math.floor(random() * items.length)]
        if (item === undefined) throw new Error('picked from an empty list')
        return item
      }
      const live = new Set<string>()
      const history: { revision: Revision; change: Change; live: Set<string> }[] = []
      const index = anIndex([], 0n)
      for (let revision = 1; revision <= 60; revision += 1) {
        const text =
          random() < 0.6
            ? `group:${pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member@group:${pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member`
            : `group:${pick(['g0', 'g1', 'g2', 'g3', 'g4'])}#member@user:${pick(['u0', 'u1', 'u2'])}`
        const change = live.has(text) ? deleted(revision, text) : created(revision, text)
        if (change.op === 'create') live.add(text)
        else live.delete(text)
        index.apply([change], BigInt(revision))
        history.push({ revision: BigInt(revision), change, live: new Set(live) })
      }
      const start = pick(history)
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
    },
  )
})
