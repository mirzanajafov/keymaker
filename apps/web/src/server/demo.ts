import pg from 'pg'
import { loadWebConfig } from './config.ts'
import { Keymaker } from './keymaker.ts'
import { Sandboxes } from './sandboxes.ts'

let sandboxes: Sandboxes | undefined

export function demoSandboxes(): Sandboxes {
  if (sandboxes === undefined) {
    const config = loadWebConfig(process.env)
    sandboxes = new Sandboxes(new pg.Pool({ connectionString: config.databaseUrl }), new Keymaker(config.keymakerUrl, config.serviceToken))
  }
  return sandboxes
}
