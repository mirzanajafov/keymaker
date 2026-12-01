import type pg from 'pg'
import { idIn, nameIn, type Subject } from './names.ts'

type ObjectType = 'group' | 'folder'

export async function namesOf(pool: pg.Pool, sandbox: string, type: ObjectType): Promise<string[]> {
  const { rows } = await pool.query<{ object_id: string }>(
    'SELECT object_id FROM demo.sandbox_objects WHERE sandbox_id = $1 AND object_type = $2 ORDER BY object_id',
    [sandbox, type],
  )
  return rows.flatMap((row) => nameIn(sandbox, row.object_id) ?? [])
}

export async function isRegistered(pool: pg.Pool, sandbox: string, type: ObjectType, name: string): Promise<boolean> {
  const { rowCount } = await pool.query('SELECT 1 FROM demo.sandbox_objects WHERE sandbox_id = $1 AND object_type = $2 AND object_id = $3', [
    sandbox,
    type,
    idIn(sandbox, name),
  ])
  return rowCount === 1
}

export async function isKnown(pool: pg.Pool, sandbox: string, subject: Subject): Promise<boolean> {
  return subject.type === 'user' || (await isRegistered(pool, sandbox, 'group', subject.group))
}

export async function register(pool: pg.Pool, sandbox: string, type: ObjectType, name: string): Promise<boolean> {
  const { rowCount } = await pool.query('INSERT INTO demo.sandbox_objects (sandbox_id, object_type, object_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
    sandbox,
    type,
    idIn(sandbox, name),
  ])
  return rowCount === 1
}
