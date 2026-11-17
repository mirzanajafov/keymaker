import { KeymakerError } from '../errors.ts'
import type { Member, Schema } from './schema.ts'

export function refuseUnknownMember(schema: Schema, type: string, name: string): void {
  if (!schema.types.get(type)?.members.has(name)) throw new KeymakerError('invalid_argument', `type '${type}' has no relation or permission '${name}'`)
}

export function memberOf(schema: Schema, type: string, name: string): Member {
  const member = schema.types.get(type)?.members.get(name)
  if (!member) throw new Error(`the schema has no ${type}#${name}, which a stored tuple reaches`)
  return member
}
