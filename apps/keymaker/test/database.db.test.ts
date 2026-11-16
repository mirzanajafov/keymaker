import { describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/store/database.ts'
import { anEmptyDatabase } from './support/databases.ts'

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
})
