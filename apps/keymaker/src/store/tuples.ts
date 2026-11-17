export type Revision = bigint

export interface Tuple {
  objectType: string
  objectId: string
  relation: string
  subjectType: string
  subjectId: string
  subjectRelation: string
}

export interface SubjectRef {
  type: string
  id: string
  relation: string
}

export interface TupleFilter {
  objectType: string
  objectId?: string | undefined
  relation?: string | undefined
  subjectType?: string | undefined
  subjectId?: string | undefined
  subjectRelation?: string | undefined
}

export interface Update {
  op: 'create' | 'touch' | 'delete'
  tuple: Tuple
}

export interface Precondition {
  op: 'must_exist' | 'must_not_exist'
  filter: TupleFilter
}

export interface Change {
  revision: Revision
  op: 'create' | 'delete'
  tuple: Tuple
}

export function formatSubject({ type, id, relation }: SubjectRef): string {
  return relation === '' ? `${type}:${id}` : `${type}:${id}#${relation}`
}

export function formatTuple({ objectType, objectId, relation, subjectType, subjectId, subjectRelation }: Tuple): string {
  return `${objectType}:${objectId}#${relation}@${formatSubject({ type: subjectType, id: subjectId, relation: subjectRelation })}`
}
