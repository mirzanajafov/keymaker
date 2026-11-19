import { Random } from '@keymaker/service/test-support/random'
import type { Tuple } from '@keymaker/service/store/tuples'

export interface Question {
  resource: string
  permission: string
  subject: string
}

export interface Asked {
  allowed: Question
  denied: Question
}

export interface SmallWorld {
  name: string
  tuples: Tuple[]
  asked: Asked
  churnGroup: string | undefined
}

export interface OrgSizes {
  users: number
  groups: number
  folders: number
  documents: number
}

export const orgSizes: OrgSizes = { users: 100_000, groups: 10_000, folders: 50_000, documents: 1_000_000 }

export const writeWorld = 'depth-8'

export const orgSeed = 1

export const orgWorldName = `org-${String(orgSeed)}`

const groupLayers = [0.3, 0.4, 0.25, 0.02, 0.012, 0.008, 0.006, 0.004]
const folderLayers = [0.1, 0.2, 0.25, 0.2, 0.15, 0.1]
const outsiderId = 'outsider'
const outsider = `user:${outsiderId}`

function tuple(objectType: string, objectId: string, relation: string, subjectType: string, subjectId: string, subjectRelation = ''): Tuple {
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}

function sharedWithGroup(objectType: string, objectId: string, relation: string, group: string): Tuple {
  return tuple(objectType, objectId, relation, 'group', group, 'member')
}

function viewing(document: string, subject: string): Question {
  return { resource: `document:${document}`, permission: 'view', subject }
}

function viewDocument(allowed: string): Asked {
  return { allowed: viewing('doc', allowed), denied: viewing('doc', outsider) }
}

export function directWorld(): SmallWorld {
  return { name: 'direct', tuples: [tuple('document', 'doc', 'viewer', 'user', 'alice')], asked: viewDocument('user:alice'), churnGroup: undefined }
}

export function depthWorld(depth: number): SmallWorld {
  const nesting = Array.from({ length: depth - 1 }, (_, level) => sharedWithGroup('group', `level_${String(level)}`, 'member', `level_${String(level + 1)}`))
  return {
    name: `depth-${String(depth)}`,
    tuples: [sharedWithGroup('document', 'doc', 'viewer', 'level_0'), ...nesting, tuple('group', `level_${String(depth - 1)}`, 'member', 'user', 'alice')],
    asked: viewDocument('user:alice'),
    churnGroup: `level_${String(depth - 1)}`,
  }
}

export function widthWorld(width: number): SmallWorld {
  const subgroups = Array.from({ length: width }, (_, n) => `sub_${String(n)}`)
  return {
    name: `width-${String(width)}`,
    tuples: [
      sharedWithGroup('document', 'doc', 'viewer', 'top'),
      ...subgroups.map((subgroup) => sharedWithGroup('group', 'top', 'member', subgroup)),
      ...subgroups.flatMap((subgroup) => Array.from({ length: 10 }, (_, n) => tuple('group', subgroup, 'member', 'user', `${subgroup}_${String(n)}`))),
    ],
    asked: viewDocument(`user:sub_${String(width - 1)}_9`),
    churnGroup: 'top',
  }
}

export function fanInWorld(groups: number): SmallWorld {
  return {
    name: `fan-in-${String(groups)}`,
    tuples: [
      sharedWithGroup('document', 'doc', 'viewer', `fan_${String(groups - 1)}`),
      sharedWithGroup('document', 'locked', 'viewer', 'outsiders'),
      tuple('group', 'outsiders', 'member', 'user', outsiderId),
      ...Array.from({ length: groups }, (_, n) => tuple('group', `fan_${String(n)}`, 'member', 'user', 'fan')),
    ],
    asked: { allowed: viewing('doc', 'user:fan'), denied: viewing('locked', 'user:fan') },
    churnGroup: `fan_${String(groups - 1)}`,
  }
}

export function membersWorld(members: number): SmallWorld {
  return {
    name: `members-${String(members)}`,
    tuples: [
      sharedWithGroup('document', 'doc', 'viewer', 'big'),
      ...Array.from({ length: members }, (_, n) => tuple('group', 'big', 'member', 'user', `member_${String(n)}`)),
      ...['deep_0', 'deep_1'].flatMap((subgroup) => [
        sharedWithGroup('group', 'big', 'member', subgroup),
        tuple('group', subgroup, 'member', 'user', `${subgroup}_user`),
      ]),
    ],
    asked: viewDocument('user:deep_1_user'),
    churnGroup: 'big',
  }
}

const smallWorlds = new Map<string, () => SmallWorld>([
  ['direct', directWorld],
  ...[1, 2, 4, 8, 16, 32].map((depth) => [`depth-${String(depth)}`, () => depthWorld(depth)] as const),
  ...[10, 100, 1000, 10_000].map((width) => [`width-${String(width)}`, () => widthWorld(width)] as const),
  ...[10, 1000].map((groups) => [`fan-in-${String(groups)}`, () => fanInWorld(groups)] as const),
  ...[1000, 10_000, 100_000].map((members) => [`members-${String(members)}`, () => membersWorld(members)] as const),
])

export const smallWorldNames = [...smallWorlds.keys()]

export function smallWorld(name: string): SmallWorld {
  const make = smallWorlds.get(name)
  if (make === undefined) throw new Error(`there is no small world called ${name}`)
  return make()
}

function layered(count: number, shares: readonly number[], random: Random, prefix: string): { ids: string[]; parents: [string, string][] } {
  const ids = Array.from({ length: count }, (_, n) => `${prefix}_${String(n)}`)
  const parents: [string, string][] = []
  let start = 0
  let above: string[] = []
  for (const [layer, share] of shares.entries()) {
    const end = layer === shares.length - 1 ? count : Math.min(count, start + Math.round(count * share))
    const here = ids.slice(start, end)
    if (above.length > 0) for (const id of here) parents.push([id, random.pick(above)])
    if (here.length > 0) above = here
    start = end
  }
  return { ids, parents }
}

export function* orgWorld(seed: number, { users, groups, folders, documents }: OrgSizes = orgSizes): Generator<Tuple> {
  const random = new Random(seed)
  const userIds = Array.from({ length: users }, (_, n) => `u_${String(n)}`)
  const nestedGroups = layered(groups, groupLayers, random, 'g')
  for (const [child, parent] of nestedGroups.parents) yield sharedWithGroup('group', parent, 'member', child)
  for (const user of userIds) {
    const memberOf = new Set(Array.from({ length: 1 + random.below(5) }, () => random.pick(nestedGroups.ids)))
    for (const group of memberOf) yield tuple('group', group, 'member', 'user', user)
  }
  const shareWith = (objectType: string, objectId: string, relation: string) =>
    random.chance(0.5)
      ? sharedWithGroup(objectType, objectId, relation, random.pick(nestedGroups.ids))
      : tuple(objectType, objectId, relation, 'user', random.pick(userIds))
  const nestedFolders = layered(folders, folderLayers, random, 'f')
  for (const [child, parent] of nestedFolders.parents) yield tuple('folder', child, 'parent', 'folder', parent)
  for (const folder of nestedFolders.ids) {
    yield tuple('folder', folder, 'owner', 'user', random.pick(userIds))
    yield shareWith('folder', folder, random.chance(0.7) ? 'viewer' : 'editor')
  }
  for (let n = 0; n < documents; n += 1) {
    const document = `d_${String(n)}`
    yield tuple('document', document, 'folder', 'folder', random.pick(nestedFolders.ids))
    yield tuple('document', document, 'owner', 'user', random.pick(userIds))
    yield shareWith('document', document, random.chance(0.7) ? 'viewer' : 'editor')
    if (random.chance(0.01)) yield shareWith('document', document, 'banned')
  }
}

export function zipf(count: number, random: Random): () => number {
  const cumulative = new Float64Array(count)
  let total = 0
  for (let rank = 0; rank < count; rank += 1) {
    total += 1 / (rank + 1)
    cumulative[rank] = total
  }
  return () => {
    const target = random.next() * total
    let low = 0
    let high = count - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if ((cumulative[middle] ?? total) < target) low = middle + 1
      else high = middle
    }
    return low
  }
}

export const ties = ['owner', 'share', 'folderOwner', 'folderShare'] as const

export type Tie = (typeof ties)[number]

export interface OrgQuestion {
  document: string
  user: string
  tiedBy: Tie | undefined
}

export interface OrgReads {
  questions: OrgQuestion[]
  writerFolders: string[]
}

interface Holders {
  owner?: string
  sharedWith?: { type: string; id: string }
  folder?: string
}

const questionSeed = 2
const tieSeed = 3
const tiedShare = 0.5
const writerFolders = 10_000

export function orgReads(count: number, sizes: OrgSizes = orgSizes): OrgReads {
  const random = new Random(questionSeed)
  const folderRank = zipf(sizes.folders, random)
  const documentRank = zipf(sizes.documents, random)
  const userRank = zipf(sizes.users, random)
  const folders = Array.from({ length: writerFolders }, () => `f_${String(folderRank())}`)
  const drawn = Array.from({ length: count }, () => {
    const document = `d_${String(documentRank())}`
    return random.chance(tiedShare) ? { document, tie: random.pick(ties) } : { document, user: `u_${String(userRank())}` }
  })
  const asked = new Set(drawn.map(({ document }) => document))
  const holders = new Map<string, Holders>()
  const memberships: Tuple[] = []
  for (const tuple of orgWorld(orgSeed, sizes)) {
    const { objectType, objectId, relation, subjectType, subjectId } = tuple
    if (objectType === 'group') {
      if (subjectType === 'user') memberships.push(tuple)
      continue
    }
    if (objectType === 'document' && !asked.has(objectId)) continue
    const key = `${objectType}:${objectId}`
    const held: Holders = holders.get(key) ?? {}
    if (relation === 'owner') held.owner = subjectId
    if (relation === 'folder') held.folder = subjectId
    if (relation === 'viewer' || relation === 'editor') held.sharedWith = { type: subjectType, id: subjectId }
    holders.set(key, held)
  }
  const members = Map.groupBy(memberships, ({ objectId }) => objectId)
  const picking = new Random(tieSeed)
  const fallbackRank = zipf(sizes.users, picking)
  const userIn = (sharedWith: Holders['sharedWith']) => {
    if (sharedWith?.type === 'user') return sharedWith.id
    const group = members.get(sharedWith?.id ?? '')
    return group === undefined ? undefined : picking.pick(group).subjectId
  }
  const tiedUser = (document: string, tie: Tie): string | undefined => {
    const own = holders.get(`document:${document}`)
    const folder = holders.get(`folder:${own?.folder ?? ''}`)
    switch (tie) {
      case 'owner':
        return own?.owner
      case 'share':
        return userIn(own?.sharedWith)
      case 'folderOwner':
        return folder?.owner
      case 'folderShare':
        return userIn(folder?.sharedWith)
    }
  }
  return {
    questions: drawn.map((question): OrgQuestion => {
      const { document } = question
      if ('user' in question) return { document, user: question.user, tiedBy: undefined }
      const user = tiedUser(document, question.tie)
      return user === undefined ? { document, user: `u_${String(fallbackRank())}`, tiedBy: undefined } : { document, user, tiedBy: question.tie }
    }),
    writerFolders: folders,
  }
}
