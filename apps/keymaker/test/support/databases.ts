import { queryRows } from '@keymaker/test-support/databases'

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
