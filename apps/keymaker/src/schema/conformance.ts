import { KeymakerError } from '../errors.ts'
import type { Schema } from './schema.ts'

export interface TupleShape {
  objectType: string
  relation: string
  subjectType: string
  subjectRelation: string
}

export function shapeProblem(schema: Schema, { objectType, relation, subjectType, subjectRelation }: TupleShape): string | undefined {
  const type = schema.types.get(objectType)
  if (!type) return `the schema has no type '${objectType}'`
  const member = type.members.get(relation)
  if (!member) return `type '${objectType}' has no relation '${relation}'`
  if (member.kind === 'permission') return `'${objectType}#${relation}' is a permission, and tuples can only name a relation`
  const allowed = member.subjects.some((subject) => subject.type === subjectType && (subject.relation ?? '') === subjectRelation)
  const shown = subjectRelation === '' ? subjectType : `${subjectType}#${subjectRelation}`
  return allowed ? undefined : `'${objectType}#${relation}' doesn't allow '${shown}' as a subject`
}

export function refuseOutsideSchema(schema: Schema, shape: TupleShape, describe: () => string): void {
  const problem = shapeProblem(schema, shape)
  if (problem !== undefined) throw new KeymakerError('schema_violation', `${describe()}: ${problem}`)
}
