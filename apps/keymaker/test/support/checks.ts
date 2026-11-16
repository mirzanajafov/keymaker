import { readFileSync } from 'node:fs'
import { onTestFinished } from 'vitest'
import { type CheckQuestion, Checker, type TraceNode } from '../../src/check/checker.ts'
import { compileSchema } from '../../src/schema/compile.ts'
import { CheckReads } from '../../src/store/check-reads.ts'
import { Database } from '../../src/store/database.ts'
import type { SubjectRef } from '../../src/store/tuples.ts'

export const documentsSchema = readFileSync(new URL('../../schemas/documents.zed', import.meta.url), 'utf8')

export function aChecker(url: string, source = documentsSchema, deadlineMs?: number): Checker {
  const database = new Database(url)
  onTestFinished(() => database.close())
  return new Checker(compileSchema(source), new CheckReads(database), deadlineMs)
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
