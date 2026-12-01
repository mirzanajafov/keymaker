import { fileURLToPath } from 'node:url'
import { migrate as migrateDirectory } from '@keymaker/migrate'

const directory = fileURLToPath(new URL('../../migrations/', import.meta.url))

export function migrate(databaseUrl: string): Promise<string[]> {
  return migrateDirectory(databaseUrl, { directory, schema: 'public' })
}
