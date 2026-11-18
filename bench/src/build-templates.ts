import { parseArgs } from 'node:util'
import { adminUrl, serviceToken, serviceUrl, withLab } from './lab.ts'
import { loadThroughWrite } from './load.ts'
import { buildTemplate, loadOrg, templateName, templates } from './templates.ts'
import { smallWorld, smallWorldNames } from './worlds.ts'

const orgSeed = 1
const { values } = parseArgs({ options: { org: { type: 'boolean', default: false } } })

await withLab(async (lab) => {
  const built = new Set((await templates(adminUrl)).map(({ name }) => name))
  for (const world of smallWorldNames) {
    const template = templateName(world)
    if (built.has(template)) continue
    await buildTemplate(adminUrl, template, async () => {
      await lab.serve(template, { checkCaches: true, groupIndex: true })
      try {
        await loadThroughWrite(serviceUrl, serviceToken, smallWorld(world).tuples)
      } finally {
        await lab.stopService()
      }
    })
  }
  const org = templateName(`org-${String(orgSeed)}`)
  if (values.org && !built.has(org)) await buildTemplate(adminUrl, org, (url) => loadOrg(url, orgSeed))
  for (const { name, bytes } of await templates(adminUrl)) console.info(`${name}\t${(bytes / 2 ** 20).toFixed(1)} MiB`)
})
