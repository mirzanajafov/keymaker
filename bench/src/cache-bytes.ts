import { getHeapStatistics } from 'node:v8'
import { cachedAnswers } from '@keymaker/service/check/checker'
import { Lru } from '@keymaker/service/check/lru'
import type { HeldSubject } from '@keymaker/service/store/check-reads'
import { Random } from '@keymaker/service/test-support/random'
import { orgSizes, zipf } from './worlds.ts'

const { gc } = globalThis
if (gc === undefined) throw new Error('run with --expose-gc, so the heap is read after a full collection on both sides of a fill')
const collect = gc

const random = new Random(5)
const pickers = {
  document: zipf(orgSizes.documents, random),
  folder: zipf(orgSizes.folders, random),
  group: zipf(orgSizes.groups, random),
  user: zipf(orgSizes.users, random),
}
const askedAbout = [
  ['document', 'd', 'view'],
  ['document', 'd', 'edit'],
  ['folder', 'f', 'view'],
  ['folder', 'f', 'edit'],
  ['group', 'g', 'member'],
] as const
const emptyEntries = 100_000
const listEntries = 10_000
const subjectsPerList = 10

function heapAfterCollecting(): number {
  collect()
  collect()
  return getHeapStatistics().used_heap_size
}

function revisionOf(entry: number): string {
  return `${String(1200 + (entry % 7))}|`
}

function objectOf(entry: number): { key: string; type: string; id: string } {
  const [type, prefix, relation] = askedAbout[entry % askedAbout.length] ?? askedAbout[0]
  const id = `${prefix}_${String(pickers[type]())}`
  return { key: `${revisionOf(entry)}${type}:${id}#${relation}`, type, id }
}

function heldBy(id: string, count: number): HeldSubject[] {
  return Array.from({ length: count }, () => ({ objectId: `${id}`, subject: { type: 'user', id: `u_${String(pickers.user())}`, relation: '' } }))
}

function grown<T extends { count: number }>(fill: () => T): { bytes: number; entries: number } {
  const before = heapAfterCollecting()
  const filled = fill()
  const bytes = heapAfterCollecting() - before
  return { bytes, entries: filled.count }
}

const answers = grown(() => {
  const lru = new Lru<boolean>(cachedAnswers)
  for (let entry = 0; entry < cachedAnswers; entry += 1) lru.set(`${objectOf(entry).key}@user:u_${String(pickers.user())}`, entry % 2 === 0)
  return lru
})
const emptyReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(emptyEntries)
  for (let entry = 0; entry < emptyEntries; entry += 1) lru.set(`${objectOf(entry).key}|usersets`, [])
  return lru
})
const listReads = grown(() => {
  const lru = new Lru<HeldSubject[]>(listEntries)
  for (let entry = 0; entry < listEntries; entry += 1) {
    const { key, id } = objectOf(entry)
    lru.set(`${key}|objects`, heldBy(id, subjectsPerList))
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
