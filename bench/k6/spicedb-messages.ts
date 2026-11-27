import { type Answer, type CheckQuestion, fieldOf, type FreshConsistency, type WriteUpdate } from './keys.ts'

interface ObjectReference {
  objectType: string
  objectId: string
}

interface SubjectReference {
  object: ObjectReference
  optionalRelation: string
}

interface Relationship {
  resource: ObjectReference
  relation: string
  subject: SubjectReference
}

export type SpiceDbConsistency = { minimizeLatency: true } | { fullyConsistent: true } | { atLeastAsFresh: { token: string } }

export interface CheckPermissionRequest {
  consistency: SpiceDbConsistency
  resource: ObjectReference
  permission: string
  subject: SubjectReference
}

export interface WriteRelationshipsRequest {
  updates: { operation: 'OPERATION_TOUCH' | 'OPERATION_DELETE'; relationship: Relationship }[]
}

const reference = /^([^:#@]+):([^:#@]+)(?:#([^:#@]+))?$/

function referenceOf(text: string): SubjectReference {
  const [, objectType, objectId, relation = ''] = reference.exec(text) ?? []
  if (objectType === undefined || objectId === undefined) throw new Error(`"${text}" isn't an object or a userset`)
  return { object: { objectType, objectId }, optionalRelation: relation }
}

export function consistencyOf(asked: FreshConsistency | undefined): SpiceDbConsistency {
  if (asked === undefined) return { minimizeLatency: true }
  if (asked.mode === 'at_least_as_fresh') return { atLeastAsFresh: { token: asked.zookie } }
  return asked.mode === 'fully_consistent' ? { fullyConsistent: true } : { minimizeLatency: true }
}

export function checkRequestOf({ resource, permission, subject }: CheckQuestion, asked: FreshConsistency | undefined): CheckPermissionRequest {
  const { object, optionalRelation } = referenceOf(resource)
  if (optionalRelation !== '') throw new Error(`a check asks about an object, and "${resource}" is a userset`)
  return { consistency: consistencyOf(asked), resource: object, permission, subject: referenceOf(subject) }
}

function relationshipOf(tuple: string): Relationship {
  const [held, holder, ...rest] = tuple.split('@')
  if (held === undefined || holder === undefined || rest.length > 0) throw new Error(`"${tuple}" isn't a tuple`)
  const { object, optionalRelation } = referenceOf(held)
  if (optionalRelation === '') throw new Error(`"${tuple}" names no relation`)
  return { resource: object, relation: optionalRelation, subject: referenceOf(holder) }
}

export function writeRequestOf(updates: readonly WriteUpdate[]): WriteRelationshipsRequest {
  return {
    updates: updates.map(({ op, tuple }) => ({ operation: op === 'touch' ? 'OPERATION_TOUCH' : 'OPERATION_DELETE', relationship: relationshipOf(tuple) })),
  }
}

export function answerOf(response: unknown): Answer {
  const permissionship = fieldOf(response, 'permissionship')
  if (permissionship === 'PERMISSIONSHIP_HAS_PERMISSION') return true
  if (permissionship === 'PERMISSIONSHIP_NO_PERMISSION') return false
  return 'neither'
}

export function writtenTokenOf(response: unknown): string | undefined {
  const token = fieldOf(fieldOf(response, 'writtenAt'), 'token')
  return typeof token === 'string' ? token : undefined
}
