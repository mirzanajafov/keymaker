import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { onTestFinished } from 'vitest'

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://keymaker:keymaker@127.0.0.1:5460/postgres'

export async function queryRows<Row extends pg.QueryResultRow>(url: string, sql: string): Promise<Row[]> {
  const client = new pg.Client(url)
  await client.connect()
  try {
    return (await client.query<Row>(sql)).rows
  } finally {
    await client.end()
  }
}

export async function anEmptyDatabase(): Promise<string> {
  const name = `keymaker_test_${randomUUID().replaceAll('-', '')}`
  await queryRows(adminUrl, `CREATE DATABASE ${name}`)
  onTestFinished(async () => {
    await queryRows(adminUrl, `DROP DATABASE ${name}`)
  })
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

export async function disconnectEveryone(url: string): Promise<void> {
  await queryRows(url, 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')
}

export async function waitingOnLock(url: string): Promise<boolean> {
  const [row] = await queryRows<{ waiting: boolean }>(
    url,
    'SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()) AS waiting',
  )
  return row?.waiting === true
}
