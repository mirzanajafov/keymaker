import { getHeapStatistics } from 'node:v8'
import { cachedAnswers } from '@keymaker/service/check/checker'
import { Lru } from '@keymaker/service/check/lru'
import type { HeldSubject } from '@keymaker/service/store/check-reads'
import { Random } from '@keymaker/service/test-support/random'
import { orgSizes, zipf } from './worlds.ts'

const { gc } = globalThis
if (gc === undefined) throw new Error('run with --expose-gc, so the heap is read after a full collection on both sides of a fill')
const collect = gc

type Kind = 'document' | 'folder' | 'group'

const random = new Random(5)
const pickers: Record<Kind | 'user', () => number> = {
  document: zipf(orgSizes.documents, random),
  folder: zipf(orgSizes.folders, random),
  group: zipf(orgSizes.groups, random),
  user: zipf(orgSizes.users, random),
}
const prefixes: Record<Kind, string> = { document: 'd', folder: 'f', group: 'g' }
const answered: readonly (readonly [Kind, string])[] = [
  ['document', 'view'],
  ['document', 'edit'],
  ['folder', 'view'],
  ['folder', 'edit'],
  ['group', 'member'],
]
const stored: readonly (readonly [Kind, string])[] = [
  ['document', 'viewer'],
  ['document', 'editor'],
  ['document', 'folder'],
  ['document', 'banned'],
  ['folder', 'parent'],
  ['folder', 'viewer'],
  ['group', 'member'],
]
const emptyEntries = 100_000
const listEntries = 10_000
const subjectsPerList = 10

const fresh = (text: string) => Buffer.from(text).toString()

function heapAfterCollecting(): number {
  collect()
  collect()
  return getHeapStatistics().used_heap_size
}

function objectOf(entry: number, relations: readonly (readonly [Kind, string])[]): { key: string; id: string } {
  const [type, relation] = relations[entry % relations.length] ?? ['group', 'member']
  const id = `${prefixes[type]}_${String(pickers[type]())}`
  return { key: `${String(1200 + (entry % 7))}|${type}:${id}#${relation}`, id }
}

function heldBy(id: string): HeldSubject[] {
  return Array.from({ length: subjectsPerList }, () => ({
    objectId: fresh(id),
    subject: { type: fresh('user'), id: fresh(`u_${String(pickers.user())}`), relation: fresh('') },
  }))
}

function grown(fill: () => { count: number }): { bytes: number; entries: number } {
  const before = heapAfterCollecting()
  const filled = fill()
  return { bytes: heapAfterCollecting() - before, entries: filled.count }
}

const answers = grown(() => {
  const lru = new Lru<boolean>(cachedAnswers)
  for (let entry = 0; entry < cachedAnswers; entry += 1) lru.set(`${objectOf(entry, answered).key}@user:u_${String(pickers.user())}`, entry % 2 === 0)
  return lru
})
const emptyReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(emptyEntries)
  for (let entry = 0; entry < emptyEntries; entry += 1) lru.set(`${objectOf(entry, stored).key}|usersets`, [])
  return lru
})
const listReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(listEntries)
  for (let entry = 0; entry < listEntries; entry += 1) {
    const { key, id } = objectOf(entry, stored)
    lru.set(`${key}|objects`, heldBy(id))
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
      sharedReadSubjectBytes: Math.round((listReads.bytes - listReads.entries * perEmptyEntry) / (listReads.entries * subjectsPerList)),
      filled: { answers: answers.entries, emptySharedReads: emptyReads.entries, sharedReadLists: listReads.entries, subjectsPerList },
    },
    null,
    2,
  ),
)
