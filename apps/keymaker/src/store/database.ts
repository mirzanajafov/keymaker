import { Logger } from '@nestjs/common'
import pg from 'pg'

const begin = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read, read only': 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
} as const

export type TransactionMode = keyof typeof begin

export interface Queryable {
  query<Row extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>
}

export class Database implements Queryable {
  private readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)

  constructor(url: string, statementTimeoutMs: number) {
    this.pool = new pg.Pool({ connectionString: url, statement_timeout: statementTimeoutMs })
    this.pool.on('error', (error) => {
      this.logger.error(`idle database connection failed: ${error.message}`)
    })
    const failedInUse = (error: Error) => {
      this.logger.error(`database connection in use failed: ${error.message}`)
    }
    this.pool.on('acquire', (client) => client.on('error', failedInUse))
    this.pool.on('release', (_error, client) => client.removeListener('error', failedInUse))
  }

  async query<Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row[]> {
    return (await this.pool.query<Row>(sql, params)).rows
  }

  async transaction<T>(mode: TransactionMode, work: (transaction: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query(begin[mode])
      const result = await work({
        query: async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await client.query<Row>(sql, params)).rows,
      })
      await client.query('COMMIT')
      return result
    } catch (error) {
      broken = await client.query('ROLLBACK').then(
        () => false,
        () => true,
      )
      throw error
    } finally {
      client.release(broken)
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close()
  }
}
