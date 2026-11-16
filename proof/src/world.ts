import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { Tuple, TupleFilter, Update } from '@keymaker/service/store/tuples'
import type { Random } from './random.ts'

export const users = ['u0', 'u1', 'u2', 'u3', 'u4', 'u5']
export const groups = ['g0', 'g1', 'g2', 'g3', 'g4']
const loopGroups = ['l0', 'l1', 'l2', 'l3', 'l4']
export const allGroups = [...groups, ...loopGroups]
export const folders = ['f0', 'f1', 'f2', 'f3']
export const documents = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']

function tuple(objectType: string, objectId: string, relation: string, subjectType: string, subjectId: string, subjectRelation = ''): Tuple {
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}

function sharedWith(random: Random, objectType: string, objectId: string, relation: string): Tuple {
  return random.chance(0.6)
    ? tuple(objectType, objectId, relation, 'user', random.pick(users))
    : tuple(objectType, objectId, relation, 'group', random.pick(groups), 'member')
}

function randomTuple(random: Random): Tuple {
  switch (random.below(6)) {
    case 0:
      return random.chance(0.4)
        ? tuple('group', random.pick(groups), 'member', 'user', random.pick(users))
        : tuple('group', random.pick(groups), 'member', 'group', random.pick(groups), 'member')
    case 1:
      return tuple('folder', random.pick(folders), 'parent', 'folder', random.pick(folders))
    case 2:
      return tuple('document', random.pick(documents), 'folder', 'folder', random.pick(folders))
    case 3:
      return random.chance(0.3)
        ? tuple('folder', random.pick(folders), 'owner', 'user', random.pick(users))
        : sharedWith(random, 'folder', random.pick(folders), random.pick(['viewer', 'editor']))
    case 4:
      return sharedWith(random, 'document', random.pick(documents), 'banned')
    default:
      return random.chance(0.3)
        ? tuple('document', random.pick(documents), 'owner', 'user', random.pick(users))
        : sharedWith(random, 'document', random.pick(documents), random.pick(['viewer', 'editor']))
  }
}

const cycles = [
  tuple('group', 'l0', 'member', 'group', 'l1', 'member'),
  tuple('group', 'l1', 'member', 'group', 'l0', 'member'),
  tuple('group', 'l0', 'member', 'group', 'l2', 'member'),
  tuple('group', 'l2', 'member', 'group', 'l3', 'member'),
  tuple('group', 'l3', 'member', 'user', 'u0'),
  tuple('group', 'l3', 'member', 'user', 'u1'),
  tuple('group', 'l4', 'member', 'group', 'l1', 'member'),
  tuple('folder', 'f0', 'parent', 'folder', 'f1'),
  tuple('folder', 'f1', 'parent', 'folder', 'f0'),
  tuple('folder', 'f2', 'parent', 'folder', 'f3'),
  tuple('folder', 'f3', 'parent', 'folder', 'f2'),
]
const seeded = new Set(cycles.map((cycle) => JSON.stringify(cycle)))

export function shuffled<T>(random: Random, items: readonly T[]): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = random.below(index + 1)
    const [here, there] = [copy[index], copy[other]]
    if (here === undefined || there === undefined) continue
    copy[index] = there
    copy[other] = here
  }
  return copy
}

export function initialTuples(random: Random): Tuple[] {
  const unique = new Map<string, Tuple>(cycles.map((cycle) => [JSON.stringify(cycle), cycle]))
  for (let n = 0; n < 40; n += 1) {
    const next = randomTuple(random)
    unique.set(JSON.stringify(next), next)
  }
  return [...unique.values()]
}

export function randomUpdates(random: Random): Update[] {
  if (random.chance(0.15)) {
    const document = random.pick(documents)
    const [from, to] = [random.pick(folders), random.pick(folders)]
    if (from !== to) {
      return [
        { op: 'delete', tuple: tuple('document', document, 'folder', 'folder', from) },
        { op: 'touch', tuple: tuple('document', document, 'folder', 'folder', to) },
      ]
    }
  }
  const next = randomTuple(random)
  return [{ op: random.chance(0.5) && !seeded.has(JSON.stringify(next)) ? 'delete' : 'touch', tuple: next }]
}

export function randomSubject(random: Random): CheckQuestion['subject'] {
  return random.chance(0.85) ? { type: 'user', id: random.pick(users), relation: '' } : { type: 'group', id: random.pick(allGroups), relation: 'member' }
}

export function randomQuestion(random: Random): CheckQuestion {
  const roll = random.next()
  if (roll < 0.2) return { objectType: 'group', objectId: random.pick(allGroups), permission: 'member', subject: randomSubject(random) }
  const onFolder = roll < 0.4
  return {
    objectType: onFolder ? 'folder' : 'document',
    objectId: random.pick(onFolder ? folders : documents),
    permission: random.pick(['view', 'edit']),
    subject: randomSubject(random),
  }
}

export function randomFilter(random: Random): TupleFilter {
  switch (random.below(3)) {
    case 0:
      return { objectType: 'document', objectId: random.pick(documents) }
    case 1:
      return { objectType: 'group', relation: 'member' }
    default:
      return { objectType: 'folder', subjectType: 'user', subjectId: random.pick(users) }
  }
}
