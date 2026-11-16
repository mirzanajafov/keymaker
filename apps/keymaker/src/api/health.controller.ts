import { Controller, Get, Inject } from '@nestjs/common'
import { KeymakerError } from '../errors.ts'
import { Database } from '../store/database.ts'

@Controller('health')
export class HealthController {
  constructor(@Inject(Database) private readonly database: Database) {}

  @Get()
  async check(): Promise<{ status: 'ok' }> {
    try {
      await this.database.query('SELECT 1')
    } catch (error) {
      throw new KeymakerError('unavailable', `the database is not reachable: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { status: 'ok' }
  }
}
