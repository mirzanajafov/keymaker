export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const { loadWebConfig } = await import('./server/config.ts')
  const { migrateDemo } = await import('./server/migrations.ts')
  const applied = await migrateDemo(loadWebConfig(process.env).databaseUrl)
  if (applied.length > 0) console.info(`applied ${applied.join(', ')}`)
}
