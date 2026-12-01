import type { TupleUpdate } from './keymaker.ts'
import { nameOf, type Subject, subjectOf } from './names.ts'
import { type Grant, isSharedRelation } from './sharing.ts'

export interface GrantChange {
  document: string
  op: TupleUpdate['op']
  grant: Grant
}

export interface Move {
  document: string
  folder: string | null
}

export interface MemberChange {
  group: string
  op: TupleUpdate['op']
  member: Subject
}

const opOf = (value: unknown): TupleUpdate['op'] | undefined => (value === 'touch' || value === 'delete' ? value : undefined)

export function grantChangeOf(form: FormData): GrantChange | undefined {
  const name = nameOf(form.get('document'))
  const op = opOf(form.get('op'))
  const relation = form.get('relation')
  const subject = subjectOf(form.get('subject'))
  if (name === undefined || op === undefined || !isSharedRelation(relation) || subject === undefined) return undefined
  return { document: name, op, grant: { relation, subject } }
}

export function moveOf(form: FormData): Move | undefined {
  const name = nameOf(form.get('document'))
  const chosen = form.get('folder')
  const folder = chosen === '' ? null : nameOf(chosen)
  return name === undefined || folder === undefined ? undefined : { document: name, folder }
}

export function memberChangeOf(form: FormData): MemberChange | undefined {
  const group = nameOf(form.get('group'))
  const op = opOf(form.get('op'))
  const member = subjectOf(form.get('member'))
  return group === undefined || op === undefined || member === undefined ? undefined : { group, op, member }
}
