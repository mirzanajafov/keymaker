import type pg from 'pg'
import { asEditor, type Barred, documentQuestion, type Reader, readerSubject } from './documents.ts'
import type { Consistency, Keymaker, ObjectFilter, TupleUpdate } from './keymaker.ts'
import { idIn, objectIn, outOfSandbox, partsOf, type Subject, subjectIn, tupleIn, writtenSubjectOf } from './names.ts'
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

export type SharingChange = 'changed' | 'invalid' | 'folder-refused' | Barred

export type SharingNotice = Exclude<SharingChange, 'changed'> | 'keymaker-unavailable'

interface Written {
  writtenAt: string | undefined
}

const documentObject = (sandbox: string, name: string): ObjectFilter => ({ objectType: 'document', objectId: idIn(sandbox, name) })

function shownTuple(sandbox: string, tuple: string): ShownTuple {
  const { relation, subject: written } = partsOf(tuple)
  const subject = writtenSubjectOf(sandbox, written)
  return { text: outOfSandbox(sandbox, tuple), grant: isSharedRelation(relation) && subject !== undefined ? { relation, subject } : undefined }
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
    const edit = await this.keymaker.check(documentQuestion(reader, name, 'edit'), { mode: 'at_least_as_fresh', zookie: reader.writtenAt })
    if (!edit.allowed) return 'refused'
    const atTheCheck: Consistency = { mode: 'at_exact_snapshot', zookie: edit.checkedAt }
    const [tree, { tuples }, folders, groups] = await Promise.all([
      this.keymaker.expand(objectIn(reader.id, 'document', name), 'view', atTheCheck),
      this.keymaker.tuplesOn(documentObject(reader.id, name), atTheCheck),
      namesOf(this.pool, reader.id, 'folder'),
      namesOf(this.pool, reader.id, 'group'),
    ])
    const access = accessOf(tree, reader.id)
    return { ...document, folders, groups, access, tuples: tuples.map((tuple) => shownTuple(reader.id, tuple)) }
  }

  async change(reader: Reader, name: string, op: TupleUpdate['op'], { relation, subject }: Grant): Promise<SharingChange> {
    if (!(await isKnown(this.pool, reader.id, subject))) return 'invalid'
    const tuple = tupleIn(reader.id, 'document', name, relation, subjectIn(reader.id, subject))
    return this.writeAsEditor(reader, name, async () => ({ writtenAt: await this.keymaker.write([{ op, tuple }]) }))
  }

  async move(reader: Reader, name: string, folder: string | null): Promise<SharingChange> {
    if (folder !== null && !(await isRegistered(this.pool, reader.id, 'folder', folder))) return 'invalid'
    const object = documentObject(reader.id, name)
    const wanted = folder === null ? [] : [tupleIn(reader.id, 'document', name, 'folder', objectIn(reader.id, 'folder', folder))]
    return this.writeAsEditor(reader, name, async (client) => {
      const held = (await this.keymaker.tuplesOn(object)).tuples.filter((tuple) => partsOf(tuple).relation === 'folder')
      const entering = wanted.filter((tuple) => !held.includes(tuple))
      if (folder !== null && entering.length > 0) {
        const intoFolder = { resource: objectIn(reader.id, 'folder', folder), permission: 'edit', subject: readerSubject(reader) }
        if (!(await this.keymaker.check(intoFolder, { mode: 'fully_consistent' })).allowed) return 'folder-refused'
      }
      const updates = [
        ...held.filter((tuple) => !wanted.includes(tuple)).map((tuple): TupleUpdate => ({ op: 'delete', tuple })),
        ...entering.map((tuple): TupleUpdate => ({ op: 'touch', tuple })),
      ]
      const writtenAt = updates.length === 0 ? undefined : await this.keymaker.write(updates)
      await client.query('UPDATE demo.documents SET folder = $3 WHERE sandbox_id = $1 AND name = $2', [reader.id, name, folder])
      return { writtenAt }
    })
  }

  private async writeAsEditor(reader: Reader, name: string, write: (client: pg.PoolClient) => Promise<Written | 'folder-refused'>): Promise<SharingChange> {
    const outcome = await asEditor(this.pool, this.keymaker, reader, name, write)
    if (typeof outcome === 'string') return outcome
    if (outcome.writtenAt !== undefined) await noteWrite(this.pool, reader.id, outcome.writtenAt)
    return 'changed'
  }
}
