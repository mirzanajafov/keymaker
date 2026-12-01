import type pg from 'pg'
import type { CheckAnswer, CheckQuestion, Consistency, Keymaker } from './keymaker.ts'
import { nameIn, objectIn, personIn } from './names.ts'
import { mostVersions } from './caps.ts'
import { isPerson, type Person } from './people.ts'
import type { Sandbox } from './sandboxes.ts'
import { inTransaction, isLockTimeout } from './transaction.ts'
import { fresher } from './written.ts'

export interface SharedDocument {
  name: string
  title: string
  folder: string | null
  canEdit: boolean
}

export interface Version {
  number: number
  author: Person
  zookie: string
}

export interface Readable {
  title: string
  folder: string | null
  body: string
  canEdit: boolean
  versions: Version[]
}

export interface OpenedDocument {
  view: CheckAnswer
  readable: Readable | undefined
}

export type Barred = 'unknown' | 'refused' | 'busy'

export type Saved = 'saved' | Barred | 'versions-full'

export type Reader = Pick<Sandbox, 'id' | 'actingAs' | 'writtenAt'>

interface DocumentRow {
  name: string
  title: string
  folder: string | null
}

interface VersionRow {
  number: number
  author: string
  zookie: string
}

interface OpenedRow extends VersionRow {
  title: string
  folder: string | null
  body: string | null
}

export const longestBody = 4000

export function versionBodyOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const body = value.replace(/\r\n?/g, '\n')
  const codePoints = Array.from(body).length
  const fits = codePoints <= longestBody && body.trim() !== '' && !body.includes('\0')
  return fits ? body : undefined
}

export const readerSubject = (reader: Reader): string => personIn(reader.id, reader.actingAs)

export function documentQuestion(reader: Reader, document: string, permission: 'view' | 'edit'): CheckQuestion {
  return { resource: objectIn(reader.id, 'document', document), permission, subject: readerSubject(reader) }
}

const namesIn = (reader: Reader, ids: readonly string[]): string[] => ids.flatMap((id) => nameIn(reader.id, id) ?? [])

export async function underDocumentLock<T>(
  pool: pg.Pool,
  sandbox: string,
  name: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T | 'unknown' | 'busy'> {
  try {
    return await inTransaction(pool, async (client): Promise<T | 'unknown'> => {
      const { rowCount } = await client.query('SELECT 1 FROM demo.documents WHERE sandbox_id = $1 AND name = $2 FOR UPDATE', [sandbox, name])
      return rowCount === 0 ? 'unknown' : work(client)
    })
  } catch (error) {
    if (isLockTimeout(error)) return 'busy'
    throw error
  }
}

const editCheckOf = (keymaker: Keymaker, reader: Reader, name: string): Promise<CheckAnswer> =>
  keymaker.check(documentQuestion(reader, name, 'edit'), { mode: 'fully_consistent' })

export function asEditor<T>(
  pool: pg.Pool,
  keymaker: Keymaker,
  reader: Reader,
  name: string,
  work: (client: pg.PoolClient, edit: CheckAnswer) => Promise<T>,
): Promise<T | Barred> {
  return underDocumentLock(pool, reader.id, name, async (client): Promise<T | 'refused'> => {
    const edit = await editCheckOf(keymaker, reader, name)
    return edit.allowed ? work(client, edit) : 'refused'
  })
}

export async function saveOn(
  client: pg.PoolClient,
  keymaker: Keymaker,
  reader: Reader,
  name: string,
  body: string,
): Promise<{ zookie: string } | 'refused' | 'versions-full'> {
  const edit = await editCheckOf(keymaker, reader, name)
  if (!edit.allowed) return 'refused'
  const { rowCount } = await client.query(
    `INSERT INTO demo.versions (sandbox_id, document, number, body, author, zookie)
     SELECT $1, $2, coalesce(max(number), 0) + 1, $3, $4, $5 FROM demo.versions WHERE sandbox_id = $1 AND document = $2
     HAVING count(*) < $6`,
    [reader.id, name, body, reader.actingAs, edit.checkedAt, mostVersions],
  )
  return rowCount === 1 ? { zookie: edit.checkedAt } : 'versions-full'
}

function versionOf(row: VersionRow): Version {
  if (!isPerson(row.author)) throw new Error(`a version was written by ${row.author}, who is not one of the demo's people`)
  return { number: row.number, author: row.author, zookie: row.zookie }
}

export class Documents {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
  ) {}

  async sharedWith(reader: Reader): Promise<SharedDocument[]> {
    const lookUp = (permission: 'view' | 'edit', consistency: Consistency) =>
      this.keymaker.lookupResources('document', permission, readerSubject(reader), consistency)
    const viewable = await lookUp('view', { mode: 'at_least_as_fresh', zookie: reader.writtenAt })
    const editable = await lookUp('edit', { mode: 'at_exact_snapshot', zookie: viewable.lookedUpAt })
    const { rows } = await this.pool.query<DocumentRow>(
      'SELECT name, title, folder FROM demo.documents WHERE sandbox_id = $1 AND name = ANY($2) ORDER BY folder NULLS LAST, title',
      [reader.id, namesIn(reader, viewable.resourceIds)],
    )
    const canEdit = new Set(namesIn(reader, editable.resourceIds))
    return rows.map((row) => ({ ...row, canEdit: canEdit.has(row.name) }))
  }

  async open(reader: Reader, name: string): Promise<OpenedDocument | undefined> {
    const { rows: newestFirst } = await this.pool.query<OpenedRow>(
      `SELECT document.title, document.folder, version.number, version.author, version.zookie,
              CASE WHEN version.number = max(version.number) OVER () THEN version.body END AS body
         FROM demo.documents AS document
         JOIN demo.versions AS version ON version.sandbox_id = document.sandbox_id AND version.document = document.name
        WHERE document.sandbox_id = $1 AND document.name = $2
        ORDER BY version.number DESC`,
      [reader.id, name],
    )
    const [newest] = newestFirst
    if (newest === undefined) return undefined
    if (newest.body === null) throw new Error(`the newest version of ${name} came without its body`)
    const asFreshAsBoth: Consistency = { mode: 'at_least_as_fresh', zookie: fresher(newest.zookie, reader.writtenAt) }
    const view = await this.keymaker.check(documentQuestion(reader, name, 'view'), asFreshAsBoth, { trace: true })
    if (!view.allowed) return { view, readable: undefined }
    const edit = await this.keymaker.check(documentQuestion(reader, name, 'edit'), { mode: 'at_exact_snapshot', zookie: view.checkedAt })
    const readable = { title: newest.title, folder: newest.folder, body: newest.body, canEdit: edit.allowed, versions: newestFirst.map(versionOf) }
    return { view, readable }
  }

  async save(reader: Reader, name: string, body: string): Promise<Saved> {
    const saved = await underDocumentLock(this.pool, reader.id, name, (client) => saveOn(client, this.keymaker, reader, name, body))
    return typeof saved === 'string' ? saved : 'saved'
  }
}
