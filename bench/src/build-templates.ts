import { parseArgs } from 'node:util'
import { adminUrl, bPrototypeUrl, serviceToken, serviceUrl, withLab } from './lab.ts'
import { loadIntoSpiceDb, spiceDbAddress } from './spicedb.ts'
import {
  bPrototypeTemplateName,
  buildTemplate,
  loadOrg,
  loadThroughService,
  type ServiceForLoading,
  spiceDbTemplateName,
  templateName,
  templates,
} from './templates.ts'
import { orgSeed, orgWorld, orgWorldName, smallWorld, smallWorldNames, writeWorld } from './worlds.ts'

const { values } = parseArgs({ options: { org: { type: 'boolean', default: false }, spicedb: { type: 'boolean', default: false } } })

await withLab(
  async (lab) => {
    const labService: ServiceForLoading = {
      start: async ({ name }) => {
        await lab.serve(name, { checkCaches: true, groupMode: 'index' })
        return serviceUrl
      },
      stop: () => lab.stopService(),
    }
    const bPrototype: ServiceForLoading = {
      start: async ({ name }) => {
        await lab.startBPrototype(name)
        return bPrototypeUrl
      },
      stop: () => lab.stopBPrototype(),
    }
    const spiceDb: ServiceForLoading = {
      start: async ({ name }) => {
        await lab.migrateSpiceDb(name)
        await lab.startSpiceDb(name)
        return spiceDbAddress
      },
      stop: () => lab.stopSpiceDb(),
    }
    const built = new Set((await templates(adminUrl)).map(({ name }) => name))
    for (const world of smallWorldNames) {
      const template = templateName(world)
      if (!built.has(template)) await buildTemplate(adminUrl, template, loadThroughService(labService, serviceToken, smallWorld(world)))
    }
    const bTemplate = bPrototypeTemplateName(writeWorld)
    if (!built.has(bTemplate)) await buildTemplate(adminUrl, bTemplate, loadThroughService(bPrototype, serviceToken, smallWorld(writeWorld)))
    const org = templateName(orgWorldName)
    if (values.org && !built.has(org)) await buildTemplate(adminUrl, org, ({ url }) => loadOrg(url, orgSeed))
    if (values.spicedb) {
      for (const world of smallWorldNames) {
        const template = spiceDbTemplateName(world)
        if (!built.has(template))
          await buildTemplate(
            adminUrl,
            template,
            loadIntoSpiceDb(spiceDb, serviceToken, () => smallWorld(world).tuples),
          )
      }
      const spiceDbOrg = spiceDbTemplateName(orgWorldName)
      if (values.org && !built.has(spiceDbOrg))
        await buildTemplate(
          adminUrl,
          spiceDbOrg,
          loadIntoSpiceDb(spiceDb, serviceToken, () => orgWorld(orgSeed)),
        )
    }
    for (const { name, bytes } of await templates(adminUrl)) console.info(`${name}\t${(bytes / 2 ** 20).toFixed(1)} MiB`)
  },
  { bPrototype: true },
)
