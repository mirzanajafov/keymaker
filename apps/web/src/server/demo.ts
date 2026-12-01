import pg from 'pg'
import { loadWebConfig } from './config.ts'
import { Documents } from './documents.ts'
import { Groups } from './groups.ts'
import { Keymaker } from './keymaker.ts'
import { Race } from './race.ts'
import { Sandboxes } from './sandboxes.ts'
import { Sharing } from './sharing.ts'

declare global {
  var keymakerDemoPool: pg.Pool | undefined
}

interface Demo {
  sandboxes: Sandboxes
  documents: Documents
  sharing: Sharing
  groups: Groups
  race: Race
}

let demo: Demo | undefined

function theDemo(): Demo {
  if (demo === undefined) {
    const config = loadWebConfig(process.env)
    globalThis.keymakerDemoPool ??= demoPool(config.databaseUrl)
    const keymaker = new Keymaker(config.keymakerUrl, config.serviceToken)
    const pool = globalThis.keymakerDemoPool
    const documents = new Documents(pool, keymaker)
    demo = {
      sandboxes: new Sandboxes(pool, keymaker),
      documents,
      sharing: new Sharing(pool, keymaker),
      groups: new Groups(pool, keymaker),
      race: new Race(pool, keymaker, documents),
    }
  }
  return demo
}

export const demoSandboxes = (): Sandboxes => theDemo().sandboxes

export const demoDocuments = (): Documents => theDemo().documents

export const demoSharing = (): Sharing => theDemo().sharing

export const demoGroups = (): Groups => theDemo().groups

export const demoRace = (): Race => theDemo().race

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
