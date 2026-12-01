import { join } from 'node:path'
import { migrate } from '@keymaker/migrate'

export function migrateDemo(databaseUrl: string, directory = join(process.cwd(), 'migrations')): Promise<string[]> {
  return migrate(databaseUrl, { directory, schema: 'demo' })
}
