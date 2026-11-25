import { adminUrl, type Lab, serviceToken, withCleanup, withLab } from './lab.ts'
import { allowedBy, spiceDbClient } from './spicedb.ts'
import { cloneWorld, onAdmin, spiceDbTemplateName } from './templates.ts'
import { smallWorld, smallWorldNames } from './worlds.ts'

const smokeDatabase = 'keymaker_spicedb_smoke'
const dropSmokeDatabase = () => onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${smokeDatabase} WITH (FORCE)`)

async function answersOn(lab: Lab, world: string): Promise<{ allowed: boolean; denied: boolean }> {
  await dropSmokeDatabase()
  await cloneWorld(adminUrl, spiceDbTemplateName(world), smokeDatabase)
  await lab.startSpiceDb(smokeDatabase)
  const client = spiceDbClient(serviceToken)
  return withCleanup(
    async () => {
      const { allowed, denied } = smallWorld(world).asked
      return { allowed: await allowedBy(client, allowed), denied: await allowedBy(client, denied) }
    },
    async () => {
      client.close()
      await lab.stopSpiceDb()
      await dropSmokeDatabase()
    },
  )
}

await withLab(async (lab) => {
  const wrong: string[] = []
  for (const world of smallWorldNames) {
    const { allowed, denied } = await answersOn(lab, world)
    console.info(`${world}: the allowed subject ${allowed ? 'may' : 'may not'} view, the denied one ${denied ? 'may' : 'may not'}`)
    if (!allowed || denied) wrong.push(world)
  }
  if (wrong.length > 0) throw new Error(`SpiceDB answered the questions of ${wrong.join(', ')} unlike Keymaker's expected answers`)
})
