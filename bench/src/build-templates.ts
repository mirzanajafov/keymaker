import { parseArgs } from 'node:util'
import { adminUrl, serviceToken, serviceUrl, withLab } from './lab.ts'
import { buildTemplate, loadOrg, loadThroughService, type ServiceForLoading, templateName, templates } from './templates.ts'
import { smallWorld, smallWorldNames } from './worlds.ts'

const orgSeed = 1
const { values } = parseArgs({ options: { org: { type: 'boolean', default: false } } })

await withLab(async (lab) => {
  const labService: ServiceForLoading = {
    start: async ({ name }) => {
      await lab.serve(name, { checkCaches: true, groupMode: 'index' })
      return serviceUrl
    },
    stop: () => lab.stopService(),
  }
  const built = new Set((await templates(adminUrl)).map(({ name }) => name))
  for (const world of smallWorldNames) {
    const template = templateName(world)
    if (!built.has(template)) await buildTemplate(adminUrl, template, loadThroughService(labService, serviceToken, smallWorld(world)))
  }
  const org = templateName(`org-${String(orgSeed)}`)
  if (values.org && !built.has(org)) await buildTemplate(adminUrl, org, ({ url }) => loadOrg(url, orgSeed))
  for (const { name, bytes } of await templates(adminUrl)) console.info(`${name}\t${(bytes / 2 ** 20).toFixed(1)} MiB`)
})
