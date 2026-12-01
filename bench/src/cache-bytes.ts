import { getHeapStatistics } from 'node:v8'
import { defaultCacheCapacities } from '@keymaker/service/check/cache-capacities'
import { nodeKey, questionKey, readKey, revisionPrefix } from '@keymaker/service/check/checker'
import { Lru } from '@keymaker/service/check/lru'
import type { HeldSubject } from '@keymaker/service/store/check-reads'
import { Random } from '@keymaker/service/test-support/random'
import { orgSizes, zipf } from './worlds.ts'

const { gc } = globalThis
if (gc === undefined) throw new Error('run with --expose-gc, so the heap is read after a full collection on both sides of a fill')
const collect = gc

type Kind = 'document' | 'folder' | 'group'

interface Read {
  type: Kind
  relation: string
  kind: 'usersets' | 'objects'
  held: { type: Kind; relation: string }
}

const random = new Random(5)
const pickers: Record<Kind | 'user', () => number> = {
  document: zipf(orgSizes.documents, random),
  folder: zipf(orgSizes.folders, random),
  group: zipf(orgSizes.groups, random),
  user: zipf(orgSizes.users, random),
}
const prefixes: Record<Kind, string> = { document: 'd', folder: 'f', group: 'g' }
const answered: readonly (readonly [Kind, string])[] = [
  ...['view', 'edit', 'owner', 'editor', 'viewer', 'banned'].map((relation) => ['document', relation] as const),
  ...['view', 'edit', 'owner', 'editor', 'viewer'].map((relation) => ['folder', relation] as const),
  ['group', 'member'],
]
const sharedBy = { type: 'group', relation: 'member' } as const
const pointingAt = { type: 'folder', relation: '' } as const
const reads: readonly Read[] = [
  ...['owner', 'editor', 'viewer', 'banned'].map((relation): Read => ({ type: 'document', relation, kind: 'usersets', held: sharedBy })),
  ...['owner', 'editor', 'viewer'].map((relation): Read => ({ type: 'folder', relation, kind: 'usersets', held: sharedBy })),
  { type: 'document', relation: 'folder', kind: 'objects', held: pointingAt },
  { type: 'folder', relation: 'parent', kind: 'objects', held: pointingAt },
]
const emptyEntries = 100_000
const heldEntries = 100_000

const fresh = (text: string) => Buffer.from(text).toString()

function heapAfterCollecting(): number {
  collect()
  collect()
  return getHeapStatistics().used_heap_size
}

const idOf = (type: Kind) => `${prefixes[type]}_${String(pickers[type]())}`
const prefixOf = (entry: number) => revisionPrefix(BigInt(1200 + (entry % 7)))

function readOf(entry: number): { key: string; id: string; read: Read } {
  const read = random.pick(reads)
  const id = idOf(read.type)
  return { key: readKey(prefixOf(entry), read.type, id, read.relation, read.kind), id, read }
}

function grown(fill: () => { count: number }): { bytes: number; entries: number } {
  const before = heapAfterCollecting()
  const filled = fill()
  return { bytes: heapAfterCollecting() - before, entries: filled.count }
}

const answers = grown(() => {
  const lru = new Lru<boolean>(defaultCacheCapacities.answers)
  for (let entry = 0; entry < defaultCacheCapacities.answers; entry += 1) {
    const [type, relation] = random.pick(answered)
    lru.set(questionKey(prefixOf(entry), nodeKey(type, idOf(type), relation), `user:u_${String(pickers.user())}`), entry % 2 === 0)
  }
  return lru
})
const emptyReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(emptyEntries)
  for (let entry = 0; entry < emptyEntries; entry += 1) lru.set(readOf(entry).key, [])
  return lru
})
const heldReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(heldEntries)
  for (let entry = 0; entry < heldEntries; entry += 1) {
    const { key, id, read } = readOf(entry)
    const subject = { type: fresh(read.held.type), id: fresh(idOf(read.held.type)), relation: fresh(read.held.relation) }
    lru.set(key, [{ objectId: fresh(id), subject }])
  }
  return lru
})
const perEmptyEntry = emptyReads.bytes / emptyReads.entries

console.info(
  JSON.stringify(
    {
      node: process.version,
      answerEntryBytes: Math.round(answers.bytes / answers.entries),
      emptySharedReadEntryBytes: Math.round(perEmptyEntry),
      sharedReadSubjectBytes: Math.round((heldReads.bytes - heldReads.entries * perEmptyEntry) / heldReads.entries),
      filled: { answers: answers.entries, emptySharedReads: emptyReads.entries, sharedReadsOfOneSubject: heldReads.entries },
    },
    null,
    2,
  ),
)
