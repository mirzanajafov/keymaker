import type { StoredTuple } from '../../src/reference.ts'

const tupleText = /^([^:#@]+):([^:#@]+)#([^:#@]+)@([^:#@]+):([^:#@]+)(?:#([^:#@]+))?$/

export function tuple(text: string): StoredTuple {
  const match = tupleText.exec(text)
  if (!match) throw new Error(`not a tuple: ${text}`)
  const [, objectType = '', objectId = '', relation = '', subjectType = '', subjectId = '', subjectRelation = ''] = match
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}
