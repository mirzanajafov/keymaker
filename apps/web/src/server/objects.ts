import { idIn, nameIn, type Subject } from './names.ts'
import type { Queries } from './transaction.ts'

type ObjectType = 'group' | 'folder'

const naturally = new Intl.Collator('en', { numeric: true })

export function byName(one: string, other: string): number {
  if (one === other) return 0
  return naturally.compare(one, other) || (one < other ? -1 : 1)
}

export async function namesOf(db: Queries, sandbox: string, type: ObjectType): Promise<string[]> {
  const { rows } = await db.query<{ object_id: string }>('SELECT object_id FROM demo.sandbox_objects WHERE sandbox_id = $1 AND object_type = $2', [
    sandbox,
    type,
  ])
  return rows
    .map((row) => {
      const name = nameIn(sandbox, row.object_id)
      if (name === undefined) throw new Error(`sandbox ${sandbox} registered ${row.object_id}, which is outside its prefix`)
      return name
    })
    .sort(byName)
}

export async function isRegistered(db: Queries, sandbox: string, type: ObjectType, name: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM demo.sandbox_objects WHERE sandbox_id = $1 AND object_type = $2 AND object_id = $3', [
    sandbox,
    type,
    idIn(sandbox, name),
  ])
  return rowCount === 1
}

export async function isKnown(db: Queries, sandbox: string, subject: Subject): Promise<boolean> {
  return subject.type === 'user' || (await isRegistered(db, sandbox, 'group', subject.group))
}

export async function register(db: Queries, sandbox: string, type: ObjectType, name: string): Promise<boolean> {
  const { rowCount } = await db.query('INSERT INTO demo.sandbox_objects (sandbox_id, object_type, object_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
    sandbox,
    type,
    idIn(sandbox, name),
  ])
  return rowCount === 1
}
