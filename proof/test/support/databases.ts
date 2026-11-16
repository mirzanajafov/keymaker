import { randomUUID } from 'node:crypto'
import { Database } from '@keymaker/service/store/database'
import { migrate } from '@keymaker/service/store/migrations'
import { onTestFinished } from 'vitest'

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://keymaker:keymaker@127.0.0.1:5460/postgres'

export async function run(url: string, sql: string): Promise<unknown[]> {
  const database = new Database(url, 0)
  try {
    return await database.query(sql)
  } finally {
    await database.close()
  }
}

export async function aMigratedDatabase(): Promise<string> {
  const name = `keymaker_proof_${randomUUID().replaceAll('-', '')}`
  await run(adminUrl, `CREATE DATABASE ${name}`)
  onTestFinished(async () => {
    await run(adminUrl, `DROP DATABASE ${name}`)
  })
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  await migrate(url.toString())
  return url.toString()
}

export async function waitingOnLock(url: string): Promise<boolean> {
  const [row] = await run(
    url,
    'SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()) AS waiting',
  )
  return typeof row === 'object' && row !== null && 'waiting' in row && row.waiting === true
}
