import { migrate } from '@keymaker/migrate'
import { Logger } from '@nestjs/common'
import { createApp } from './bootstrap.ts'
import { loadConfig } from './config.ts'
import { migrationsDirectory } from './store/migrations.ts'

const config = loadConfig(process.env)
const applied = await migrate(config.databaseUrl, { directory: migrationsDirectory })
if (applied.length > 0) Logger.log(`applied ${applied.join(', ')}`, 'Migrations')
const app = await createApp(config)
await app.listen(config.port, '0.0.0.0')
