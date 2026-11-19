export interface TupleB {
  objectType: string
  objectId: string
  relation: string
  subjectType: string
  subjectId: string
  subjectRelation: string
}

export class InvalidInput extends Error {}

const name = '[a-z][a-z0-9_]{1,62}[a-z0-9]'
const id = '[A-Za-z0-9_/-]{1,128}'
const namePattern = new RegExp(`^${name}$`)
const objectPattern = new RegExp(`^(${name}):(${id})$`)
const tuplePattern = new RegExp(`^(${name}):(${id})#(${name})@(${name}):(${id})(?:#(${name}))?$`)

export function parseNameB(text: string, what: string): string {
  if (!namePattern.test(text)) throw new InvalidInput(`${what} '${text}' isn't a valid name`)
  return text
}

export function parseObjectB(text: string): { type: string; id: string } {
  const [, type, objectId] = objectPattern.exec(text) ?? []
  if (type === undefined || objectId === undefined) throw new InvalidInput(`'${text}' isn't an object of the form type:id`)
  return { type, id: objectId }
}

export function formatSubjectB(type: string, id: string, relation: string): string {
  return relation === '' ? `${type}:${id}` : `${type}:${id}#${relation}`
}

export function formatTupleB({ objectType, objectId, relation, subjectType, subjectId, subjectRelation }: TupleB): string {
  return `${objectType}:${objectId}#${relation}@${formatSubjectB(subjectType, subjectId, subjectRelation)}`
}

export function parseTupleB(text: string): TupleB {
  const [, objectType, objectId, relation, subjectType, subjectId, subjectRelation = ''] = tuplePattern.exec(text) ?? []
  if (objectType === undefined || objectId === undefined || relation === undefined || subjectType === undefined || subjectId === undefined) {
    throw new InvalidInput(`'${text}' isn't a tuple of the form type:id#relation@type:id or type:id#relation@type:id#relation`)
  }
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}
