import type pg from 'pg'
import type { CheckAnswer, CheckQuestion, Consistency, Keymaker } from './keymaker.ts'
import type { Sandbox } from './sandboxes.ts'
import { isPerson, type Person } from './seed.ts'
import { inTransaction } from './transaction.ts'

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

export type Saved = 'saved' | 'refused' | 'unknown'

export type SaveNotice = 'invalid' | 'unknown' | 'refused' | 'keymaker-unavailable'

export interface SaveRefusal {
  notice: SaveNotice
  body: string
}

type Reader = Pick<Sandbox, 'id' | 'actingAs' | 'writtenAt'>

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

export const longestBody = 4000
const documentName = /^[a-z0-9-]{1,40}$/

export function documentNameOf(value: unknown): string | undefined {
  return typeof value === 'string' && documentName.test(value) ? value : undefined
}

export function versionBodyOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const body = value.replace(/\r\n?/g, '\n')
  const codePoints = Array.from(body).length
  const fits = codePoints <= longestBody && body.trim() !== '' && !body.includes('\0')
  return fits ? body : undefined
}

const subjectOf = (reader: Reader): string => `user:${reader.id}/${reader.actingAs}`

function question(reader: Reader, document: string, permission: 'view' | 'edit'): CheckQuestion {
  return { resource: `document:${reader.id}/${document}`, permission, subject: subjectOf(reader) }
}

function namesIn(reader: Reader, ids: readonly string[]): string[] {
  const prefix = `${reader.id}/`
  return ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length))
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
    const asFreshAsItsWrites: Consistency = { mode: 'at_least_as_fresh', zookie: reader.writtenAt }
    const lookUp = async (permission: 'view' | 'edit'): Promise<string[]> =>
      namesIn(reader, await this.keymaker.lookupResources('document', permission, subjectOf(reader), asFreshAsItsWrites))
    const [viewable, editable] = await Promise.all([lookUp('view'), lookUp('edit')])
    const { rows } = await this.pool.query<DocumentRow>(
      'SELECT name, title, folder FROM demo.documents WHERE sandbox_id = $1 AND name = ANY($2) ORDER BY folder NULLS LAST, title',
      [reader.id, viewable],
    )
    const canEdit = new Set(editable)
    return rows.map((row) => ({ ...row, canEdit: canEdit.has(row.name) }))
  }

  async open(reader: Reader, name: string): Promise<OpenedDocument | undefined> {
    const document = await this.find(reader, name)
    if (document === undefined) return undefined
    const { rows: newestFirst } = await this.pool.query<{ zookie: string; body: string }>(
      'SELECT zookie, body FROM demo.versions WHERE sandbox_id = $1 AND document = $2 ORDER BY number DESC LIMIT 1',
      [reader.id, name],
    )
    const [newest] = newestFirst
    if (newest === undefined) throw new Error(`document ${name} of sandbox ${reader.id} has no version`)
    const asFreshAsNewest: Consistency = { mode: 'at_least_as_fresh', zookie: newest.zookie }
    const view = await this.keymaker.check(question(reader, name, 'view'), asFreshAsNewest, { trace: true })
    if (!view.allowed) return { view, readable: undefined }
    const [edit, versions] = await Promise.all([
      this.keymaker.check(question(reader, name, 'edit'), asFreshAsNewest),
      this.pool.query<VersionRow>('SELECT number, author, zookie FROM demo.versions WHERE sandbox_id = $1 AND document = $2 ORDER BY number DESC', [
        reader.id,
        name,
      ]),
    ])
    const readable = { title: document.title, folder: document.folder, body: newest.body, canEdit: edit.allowed, versions: versions.rows.map(versionOf) }
    return { view, readable }
  }

  async save(reader: Reader, name: string, body: string): Promise<Saved> {
    return inTransaction(this.pool, async (client): Promise<Saved> => {
      const { rowCount } = await client.query('SELECT 1 FROM demo.documents WHERE sandbox_id = $1 AND name = $2 FOR UPDATE', [reader.id, name])
      if (rowCount === 0) return 'unknown'
      const edit = await this.keymaker.check(question(reader, name, 'edit'), { mode: 'fully_consistent' })
      if (!edit.allowed) return 'refused'
      await client.query(
        `INSERT INTO demo.versions (sandbox_id, document, number, body, author, zookie)
         SELECT $1, $2, coalesce(max(number), 0) + 1, $3, $4, $5 FROM demo.versions WHERE sandbox_id = $1 AND document = $2`,
        [reader.id, name, body, reader.actingAs, edit.checkedAt],
      )
      return 'saved'
    })
  }

  private async find(reader: Reader, name: string): Promise<DocumentRow | undefined> {
    const found = await this.pool.query<DocumentRow>('SELECT name, title, folder FROM demo.documents WHERE sandbox_id = $1 AND name = $2', [reader.id, name])
    return found.rows[0]
  }
}
