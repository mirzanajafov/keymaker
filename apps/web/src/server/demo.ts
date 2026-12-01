import pg from 'pg'
import { loadWebConfig } from './config.ts'
import { Keymaker } from './keymaker.ts'
import { Sandboxes } from './sandboxes.ts'

declare global {
  var keymakerDemoPool: pg.Pool | undefined
}

let sandboxes: Sandboxes | undefined

export function demoSandboxes(): Sandboxes {
  if (sandboxes === undefined) {
    const config = loadWebConfig(process.env)
    globalThis.keymakerDemoPool ??= demoPool(config.databaseUrl)
    sandboxes = new Sandboxes(globalThis.keymakerDemoPool, new Keymaker(config.keymakerUrl, config.serviceToken))
  }
  return sandboxes
}

export function demoPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl })
  pool.on('error', (error) => {
    console.error(`idle demo database connection failed: ${error.message}`)
  })
  const failedInUse = (error: Error) => {
    console.error(`demo database connection in use failed: ${error.message}`)
  }
  pool.on('acquire', (client) => client.on('error', failedInUse))
  pool.on('release', (_error, client) => client.removeListener('error', failedInUse))
  return pool
}
