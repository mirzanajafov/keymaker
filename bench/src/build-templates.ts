import { parseArgs } from 'node:util'
import { adminUrl, bPrototypeUrl, serviceToken, serviceUrl, withLab } from './lab.ts'
import { bulkImportEnvironment, loadIntoSpiceDb, spiceDbAddress } from './spicedb.ts'
import {
  bPrototypeTemplateName,
  type BuildTarget,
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
        await lab.startSpiceDb(name, bulkImportEnvironment)
        return spiceDbAddress
      },
      stop: () => lab.stopSpiceDb(),
    }
    const built = new Set((await templates(adminUrl)).map(({ name }) => name))
    const seconds = new Map<string, number>()
    const build = async (name: string, load: (target: BuildTarget) => Promise<void>) => {
      if (built.has(name)) return
      const startedAt = performance.now()
      await buildTemplate(adminUrl, name, load)
      seconds.set(name, (performance.now() - startedAt) / 1000)
    }
    for (const world of smallWorldNames) await build(templateName(world), loadThroughService(labService, serviceToken, smallWorld(world)))
    await build(bPrototypeTemplateName(writeWorld), loadThroughService(bPrototype, serviceToken, smallWorld(writeWorld)))
    if (values.org) await build(templateName(orgWorldName), ({ url }) => loadOrg(url, orgSeed))
    if (values.spicedb) {
      for (const world of smallWorldNames)
        await build(
          spiceDbTemplateName(world),
          loadIntoSpiceDb(spiceDb, serviceToken, () => smallWorld(world).tuples),
        )
      if (values.org)
        await build(
          spiceDbTemplateName(orgWorldName),
          loadIntoSpiceDb(spiceDb, serviceToken, () => orgWorld(orgSeed)),
        )
    }
    for (const { name, bytes } of await templates(adminUrl)) {
      const took = seconds.get(name)
      console.info(`${name}\t${(bytes / 2 ** 20).toFixed(1)} MiB${took === undefined ? '' : `\t${took.toFixed(1)} s`}`)
    }
  },
  { bPrototype: true },
)
