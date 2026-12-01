import { isPerson, type Person } from './people.ts'

export type Subject = { type: 'user'; person: Person } | { type: 'group'; group: string }

export interface TupleParts {
  object: string
  relation: string
  subject: string
}

const name = '[a-z0-9-]{1,40}'
const objectName = new RegExp(`^${name}$`)
const shownSubject = new RegExp(`^(user|group):(${name})$`)

const prefixOf = (sandbox: string): string => `${sandbox}/`

export function nameOf(value: unknown): string | undefined {
  return typeof value === 'string' && objectName.test(value) ? value : undefined
}

export function subjectOf(value: unknown): Subject | undefined {
  const [, type, named] = typeof value === 'string' ? (shownSubject.exec(value) ?? []) : []
  if (type === 'user' && isPerson(named)) return { type, person: named }
  if (type === 'group' && named !== undefined) return { type, group: named }
  return undefined
}

export function shown(subject: Subject): string {
  return subject.type === 'user' ? `user:${subject.person}` : `group:${subject.group}`
}

export const idIn = (sandbox: string, name: string): string => `${prefixOf(sandbox)}${name}`

export const objectIn = (sandbox: string, type: string, name: string): string => `${type}:${idIn(sandbox, name)}`

export const referenceIn = (sandbox: string, shownReference: string): string => shownReference.replace(':', `:${prefixOf(sandbox)}`)

export const personIn = (sandbox: string, person: Person): string => objectIn(sandbox, 'user', person)

export function subjectIn(sandbox: string, subject: Subject): string {
  return subject.type === 'user' ? personIn(sandbox, subject.person) : `${objectIn(sandbox, 'group', subject.group)}#member`
}

export function tupleIn(sandbox: string, type: string, name: string, relation: string, subject: string): string {
  return `${objectIn(sandbox, type, name)}#${relation}@${subject}`
}

export function nameIn(sandbox: string, id: string): string | undefined {
  const prefix = prefixOf(sandbox)
  return id.startsWith(prefix) ? id.slice(prefix.length) : undefined
}

export function shortNameOf(sandbox: string, reference: string): string {
  const id = reference.slice(reference.indexOf(':') + 1)
  return nameIn(sandbox, id) ?? id
}

export const outOfSandbox = (sandbox: string, written: string): string => written.replaceAll(`:${prefixOf(sandbox)}`, ':')

export function partsOf(tuple: string): TupleParts {
  const hash = tuple.indexOf('#')
  const at = tuple.indexOf('@')
  return { object: tuple.slice(0, hash), relation: tuple.slice(hash + 1, at), subject: tuple.slice(at + 1) }
}

export function writtenSubjectOf(sandbox: string, written: string): Subject | undefined {
  const subject = subjectOf(outOfSandbox(sandbox, written).replace(/#member$/, ''))
  return subject !== undefined && subjectIn(sandbox, subject) === written ? subject : undefined
}
