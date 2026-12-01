import pg from 'pg'
import { loadWebConfig } from './config.ts'
import { Documents } from './documents.ts'
import { Keymaker } from './keymaker.ts'
import { Sandboxes } from './sandboxes.ts'

declare global {
  var keymakerDemoPool: pg.Pool | undefined
}

interface Demo {
  sandboxes: Sandboxes
  documents: Documents
}

let demo: Demo | undefined

function theDemo(): Demo {
  if (demo === undefined) {
    const config = loadWebConfig(process.env)
    globalThis.keymakerDemoPool ??= demoPool(config.databaseUrl)
    const keymaker = new Keymaker(config.keymakerUrl, config.serviceToken)
    demo = { sandboxes: new Sandboxes(globalThis.keymakerDemoPool, keymaker), documents: new Documents(globalThis.keymakerDemoPool, keymaker) }
  }
  return demo
}

export const demoSandboxes = (): Sandboxes => theDemo().sandboxes

export const demoDocuments = (): Documents => theDemo().documents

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
