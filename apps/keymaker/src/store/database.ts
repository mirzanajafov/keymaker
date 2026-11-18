import { Logger } from '@nestjs/common'
import pg from 'pg'
import { KeymakerError } from '../errors.ts'
import { Histogram } from '../stats/histogram.ts'
import { Listener } from './listener.ts'

const queryCanceled = '57014'
export const noStatementTimeout = 0

const begin = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read, read only': 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
} as const

export type TransactionMode = keyof typeof begin

export interface Queryable {
  query<Row extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>
}

export class Database implements Queryable {
  readonly poolWait = new Histogram()
  queries = 0
  private readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)

  constructor(
    private readonly url: string,
    private readonly statementTimeoutMs: number,
  ) {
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
    const client = await this.connect()
    let failure: Error | undefined
    try {
      return await this.run<Row>(client, sql, params)
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
      throw error
    } finally {
      client.release(failure)
    }
  }

  async transaction<T>(mode: TransactionMode, work: (transaction: Queryable) => Promise<T>, statementTimeoutMs = this.statementTimeoutMs): Promise<T> {
    const client = await this.connect()
    let broken = false
    try {
      await client.query(begin[mode])
      if (statementTimeoutMs !== this.statementTimeoutMs) await client.query("SELECT set_config('statement_timeout', $1, true)", [String(statementTimeoutMs)])
      const result = await work({
        query: async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => this.run<Row>(client, sql, params, statementTimeoutMs),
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

  async listen(channel: string, onNotify: () => void): Promise<Listener> {
    return Listener.start(this.url, channel, onNotify)
  }

  private async connect(): Promise<pg.PoolClient> {
    const asked = performance.now()
    const client = await this.pool.connect()
    this.poolWait.record(performance.now() - asked)
    return client
  }

  private async run<Row extends pg.QueryResultRow>(
    queryable: pg.PoolClient,
    sql: string,
    params: unknown[],
    statementTimeoutMs = this.statementTimeoutMs,
  ): Promise<Row[]> {
    this.queries += 1
    try {
      return (await queryable.query<Row>(sql, params)).rows
    } catch (error) {
      if (error instanceof pg.DatabaseError && error.code === queryCanceled && statementTimeoutMs !== noStatementTimeout) {
        throw new KeymakerError('deadline_exceeded', `a query ran past the ${String(statementTimeoutMs)} ms statement timeout`)
      }
      throw error
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close()
  }
}
