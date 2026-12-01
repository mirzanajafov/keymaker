import { readFileSync } from 'node:fs'
import type { GroupMode } from '../../src/config.ts'
import { onTestFinished } from 'vitest'
import { type CacheCapacities, defaultCacheCapacities } from '../../src/check/cache-capacities.ts'
import { type CheckQuestion, Checker, checkDeadlineMs, type TraceNode } from '../../src/check/checker.ts'
import { GroupIndex, type IndexedRelation } from '../../src/groups/group-index.ts'
import { nothingPlanted } from '../../src/planted/planted.ts'
import { compileSchema } from '../../src/schema/compile.ts'
import { documentsSchemaFile } from '../../src/schema/documents.ts'
import { CheckReads } from '../../src/store/check-reads.ts'
import { Database } from '../../src/store/database.ts'
import type { SubjectRef } from '../../src/store/tuples.ts'

export const documentsSchema = readFileSync(documentsSchemaFile, 'utf8')

export function aCheckerWith(
  url: string,
  {
    source = documentsSchema,
    deadlineMs = checkDeadlineMs,
    groups = new GroupIndex([], [], 0n, nothingPlanted),
    groupMode = 'index',
    statementTimeoutMs = checkDeadlineMs,
    dedup = true,
    capacities = defaultCacheCapacities,
  }: {
    source?: string
    deadlineMs?: number
    groups?: GroupIndex
    groupMode?: GroupMode
    statementTimeoutMs?: number
    dedup?: boolean
    capacities?: CacheCapacities
  } = {},
): { checker: Checker; reads: CheckReads; database: Database } {
  const database = new Database(url, statementTimeoutMs)
  onTestFinished(() => database.close())
  const reads = new CheckReads(database)
  return { checker: new Checker(compileSchema(source), reads, nothingPlanted, groups, { deadlineMs, groupMode, dedup, capacities }), reads, database }
}

export function aChecker(url: string, source = documentsSchema, deadlineMs = checkDeadlineMs): Checker {
  return aCheckerWith(url, { source, deadlineMs }).checker
}

export function groupMembers(index: GroupIndex): IndexedRelation {
  const indexed = index.relation('group', 'member')
  if (!indexed) throw new Error('group#member is not indexed')
  return indexed
}

export function subject(text: string): SubjectRef {
  const [object = '', relation = ''] = text.split('#')
  const [type = '', id = ''] = object.split(':')
  return { type, id, relation }
}

export function question(text: string): CheckQuestion {
  const [resource = '', subjectText = ''] = text.split('@')
  const [object = '', permission = ''] = resource.split('#')
  const [objectType = '', objectId = ''] = object.split(':')
  return { objectType, objectId, permission, subject: subject(subjectText) }
}

export function flatten(node: TraceNode | undefined): TraceNode[] {
  return node ? [node, ...node.children.flatMap(flatten)] : []
}
