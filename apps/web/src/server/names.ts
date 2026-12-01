import { isPerson, type Person } from './people.ts'

export type Subject = { type: 'user'; person: Person } | { type: 'group'; group: string }

const name = '[a-z0-9-]{1,40}'
const objectName = new RegExp(`^${name}$`)
const shownSubject = new RegExp(`^(user|group):(${name})$`)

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

export function subjectIn(sandbox: string, subject: Subject): string {
  return subject.type === 'user' ? `user:${sandbox}/${subject.person}` : `group:${sandbox}/${subject.group}#member`
}

export function writtenSubjectOf(sandbox: string, written: string): Subject | undefined {
  const subject = subjectOf(written.replace(`:${sandbox}/`, ':').replace(/#member$/, ''))
  return subject !== undefined && subjectIn(sandbox, subject) === written ? subject : undefined
}
