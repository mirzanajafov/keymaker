import { readFileSync } from 'node:fs'
import { onTestFinished } from 'vitest'
import { type CheckQuestion, Checker, checkDeadlineMs, type TraceNode } from '../../src/check/checker.ts'
import { GroupIndex, type IndexedRelation } from '../../src/groups/group-index.ts'
import { nothingPlanted } from '../../src/planted/planted.ts'
import { compileSchema } from '../../src/schema/compile.ts'
import { documentsSchemaFile } from '../../src/schema/documents.ts'
import { CheckReads, type HeldSubject } from '../../src/store/check-reads.ts'
import { Database } from '../../src/store/database.ts'
import type { Revision, SubjectRef } from '../../src/store/tuples.ts'

export const documentsSchema = readFileSync(documentsSchemaFile, 'utf8')

export class CountingReads extends CheckReads {
  queries = 0

  override async holding(objectType: string, objectIds: readonly string[], relation: string, subject: SubjectRef, snapshot: Revision): Promise<string[]> {
    this.queries += 1
    return super.holding(objectType, objectIds, relation, subject, snapshot)
  }

  override async subjects(
    objectType: string,
    objectIds: readonly string[],
    relation: string,
    snapshot: Revision,
    kind: 'usersets' | 'objects',
  ): Promise<HeldSubject[]> {
    this.queries += 1
    return super.subjects(objectType, objectIds, relation, snapshot, kind)
  }

  override async subjectsOf(objectType: string, objectId: string, relation: string, snapshot: Revision, limit: number): Promise<SubjectRef[]> {
    this.queries += 1
    return super.subjectsOf(objectType, objectId, relation, snapshot, limit)
  }
}

export function aCheckerWith(
  url: string,
  {
    source = documentsSchema,
    deadlineMs = checkDeadlineMs,
    groups = new GroupIndex([], [], 0n, nothingPlanted),
  }: { source?: string; deadlineMs?: number; groups?: GroupIndex } = {},
): { checker: Checker; reads: CountingReads } {
  const database = new Database(url, checkDeadlineMs)
  onTestFinished(() => database.close())
  const reads = new CountingReads(database)
  return { checker: new Checker(compileSchema(source), reads, nothingPlanted, groups, { deadlineMs }), reads }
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
