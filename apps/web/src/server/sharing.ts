import type pg from 'pg'
import { asEditor, type Barred, documentQuestion, type Reader } from './documents.ts'
import type { Consistency, Keymaker, ObjectFilter, TupleUpdate } from './keymaker.ts'
import { type Subject, subjectIn, writtenSubjectOf } from './names.ts'
import { isKnown, isRegistered, namesOf } from './objects.ts'
import { type Access, accessOf } from './reasons.ts'
import { noteWrite } from './written.ts'

export const sharedRelations = ['viewer', 'editor', 'banned'] as const

export type SharedRelation = (typeof sharedRelations)[number]

export const isSharedRelation = (value: unknown): value is SharedRelation => sharedRelations.some((relation) => relation === value)

export interface Grant {
  relation: SharedRelation
  subject: Subject
}

export interface ShownTuple {
  text: string
  grant: Grant | undefined
}

export interface DocumentSharing {
  title: string
  folder: string | null
  folders: string[]
  groups: string[]
  access: Access
  tuples: ShownTuple[]
}

export type SharingChange = 'changed' | 'invalid' | Barred

export type SharingNotice = Exclude<SharingChange, 'changed'> | 'keymaker-unavailable'

const documentObject = (sandbox: string, name: string): ObjectFilter => ({ objectType: 'document', objectId: `${sandbox}/${name}` })

function shownTuple(sandbox: string, tuple: string): ShownTuple {
  const at = tuple.indexOf('@')
  const relation = tuple.slice(tuple.indexOf('#') + 1, at)
  const subject = writtenSubjectOf(sandbox, tuple.slice(at + 1))
  return { text: tuple.replaceAll(`:${sandbox}/`, ':'), grant: isSharedRelation(relation) && subject !== undefined ? { relation, subject } : undefined }
}

export class Sharing {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
  ) {}

  async of(reader: Reader, name: string): Promise<DocumentSharing | 'unknown' | 'refused'> {
    const { rows } = await this.pool.query<{ title: string; folder: string | null }>(
      'SELECT title, folder FROM demo.documents WHERE sandbox_id = $1 AND name = $2',
      [reader.id, name],
    )
    const [document] = rows
    if (document === undefined) return 'unknown'
    const asFreshAsItsWrites: Consistency = { mode: 'at_least_as_fresh', zookie: reader.writtenAt }
    const edit = await this.keymaker.check(documentQuestion(reader, name, 'edit'), asFreshAsItsWrites)
    if (!edit.allowed) return 'refused'
    const object = documentObject(reader.id, name)
    const [expansion, tuples, folders, groups] = await Promise.all([
      this.keymaker.expand(`document:${object.objectId}`, 'view', asFreshAsItsWrites),
      this.keymaker.tuplesOn(object, asFreshAsItsWrites),
      namesOf(this.pool, reader.id, 'folder'),
      namesOf(this.pool, reader.id, 'group'),
    ])
    const access = accessOf(expansion.tree, reader.id)
    return { ...document, folders, groups, access, tuples: tuples.map((tuple) => shownTuple(reader.id, tuple)) }
  }

  async change(reader: Reader, name: string, op: TupleUpdate['op'], { relation, subject }: Grant): Promise<SharingChange> {
    if (!(await isKnown(this.pool, reader.id, subject))) return 'invalid'
    const tuple = `document:${reader.id}/${name}#${relation}@${subjectIn(reader.id, subject)}`
    return this.writeAsEditor(reader, name, () => this.keymaker.write([{ op, tuple }]))
  }

  async move(reader: Reader, name: string, folder: string | null): Promise<SharingChange> {
    if (folder !== null && !(await isRegistered(this.pool, reader.id, 'folder', folder))) return 'invalid'
    const object = documentObject(reader.id, name)
    const wanted = folder === null ? [] : [`document:${object.objectId}#folder@folder:${reader.id}/${folder}`]
    return this.writeAsEditor(reader, name, async (client) => {
      const held = (await this.keymaker.tuplesOn(object)).filter((tuple) => tuple.startsWith(`document:${object.objectId}#folder@`))
      const updates = [
        ...held.filter((tuple) => !wanted.includes(tuple)).map((tuple): TupleUpdate => ({ op: 'delete', tuple })),
        ...wanted.filter((tuple) => !held.includes(tuple)).map((tuple): TupleUpdate => ({ op: 'touch', tuple })),
      ]
      const writtenAt = updates.length === 0 ? undefined : await this.keymaker.write(updates)
      await client.query('UPDATE demo.documents SET folder = $3 WHERE sandbox_id = $1 AND name = $2', [reader.id, name, folder])
      return writtenAt
    })
  }

  private async writeAsEditor(reader: Reader, name: string, write: (client: pg.PoolClient) => Promise<string | undefined>): Promise<SharingChange> {
    const outcome = await asEditor(this.pool, this.keymaker, reader, name, async (client) => ({ writtenAt: await write(client) }))
    if (typeof outcome === 'string') return outcome
    if (outcome.writtenAt !== undefined) await noteWrite(this.pool, reader.id, outcome.writtenAt)
    return 'changed'
  }
}
