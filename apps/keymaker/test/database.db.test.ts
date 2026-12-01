import { anEmptyDatabase } from '@keymaker/test-support/databases'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/store/database.ts'

describe('the database pool', () => {
  it('cancels a statement that runs past its timeout, so a slow query cannot hold a check past its deadline', async () => {
    const database = new Database(await anEmptyDatabase(), 200)
    onTestFinished(() => database.close())

    await expect(database.query('SELECT pg_sleep(2)')).rejects.toMatchObject({
      code: 'deadline_exceeded',
      message: 'a query ran past the 200 ms statement timeout',
    })
  })

  it('gives a transaction its own statement timeout when asked, and names that timeout when a query runs past it', async () => {
    const database = new Database(await anEmptyDatabase(), 5000)
    onTestFinished(() => database.close())

    await expect(database.transaction('repeatable read, read only', (transaction) => transaction.query('SELECT pg_sleep(2)'), 200)).rejects.toMatchObject({
      code: 'deadline_exceeded',
      message: 'a query ran past the 200 ms statement timeout',
    })
  })

  it.each(['commits', 'rolls back'])(
    "keeps a transaction's own statement timeout inside it when it %s, so the connection's next user has the default",
    async (ending) => {
      const database = new Database(await anEmptyDatabase(), 200)
      onTestFinished(() => database.close())
      let inside: number | undefined

      const done = database.transaction(
        'repeatable read, read only',
        async (transaction) => {
          const [row] = await transaction.query<{ pid: number }>('SELECT pg_backend_pid() AS pid, pg_sleep(0.4)')
          inside = row?.pid
          if (ending === 'rolls back') throw new Error('the work failed')
        },
        5000,
      )
      await done.catch(() => undefined)
      const [after] = await database.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')

      expect(inside).toBeDefined()
      expect(after?.pid).toBe(inside)
      await expect(database.query('SELECT pg_sleep(1)')).rejects.toMatchObject({
        code: 'deadline_exceeded',
        message: 'a query ran past the 200 ms statement timeout',
      })
    },
  )
})
