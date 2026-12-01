import { disconnectEveryone } from '@keymaker/service/test-support/databases'
import { anEmptyDatabase } from '@keymaker/test-support/databases'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { demoPool } from '../src/server/demo.ts'

describe("the demo's database pool", () => {
  it('logs and keeps serving when Postgres drops its connections, idle or in use', async () => {
    const failures = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onTestFinished(() => {
      failures.mockRestore()
    })
    const url = await anEmptyDatabase()
    const pool = demoPool(url)
    onTestFinished(() => pool.end())
    const inUse = await pool.connect()
    await pool.query('SELECT 1')

    await disconnectEveryone(url)

    await vi.waitFor(() => {
      expect(failures.mock.calls.flat()).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^idle demo database connection failed: /) as unknown,
          expect.stringMatching(/^demo database connection in use failed: /) as unknown,
        ]) as unknown,
      )
    })
    inUse.release(true)
    expect((await pool.query<{ answer: number }>('SELECT 1 AS answer')).rows).toEqual([{ answer: 1 }])
  })
})
