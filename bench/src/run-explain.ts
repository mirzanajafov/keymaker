import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { checkArchiveRoom, moveToArchive } from './archive.ts'
import { explainWalk } from './explain.ts'
import { adminUrl, withCleanup, withPostgres } from './lab.ts'
import { rawPath, roots } from './paths.ts'
import { waitUntilQuiet, withSampling } from './sampling.ts'
import { localDate } from './session.ts'
import { refuseLeftovers } from './stopped.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'

const database = 'keymaker_explain'
const dir = `e0/${localDate()}/explain-${new Date().toISOString().replaceAll(':', '-')}`

await checkArchiveRoom(roots.archive)
const explained = await withPostgres((commit) =>
  withSampling(async (sampling) => {
    const start = await waitUntilQuiet(sampling, `${rawPath(dir)}start.json`)
    await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    const url = await cloneWorld(adminUrl, templateName('org-1'), database)
    return withCleanup(
      async () => ({ commit, start, statements: await explainWalk(url) }),
      async () => {
        await onAdmin(adminUrl, `DROP DATABASE ${database} WITH (FORCE)`)
      },
    )
  }),
)
await refuseLeftovers()
const summary = {
  commit: explained.commit,
  start: explained.start,
  statements: explained.statements.map(({ statement, firstTouch, repeat }) => ({ statement, firstTouch, repeat })),
}
const resultFile = join(roots.results, `${dir}.json`)
await mkdir(dirname(resultFile), { recursive: true })
await writeFile(resultFile, `${JSON.stringify(summary, null, 2)}\n`)
await mkdir(rawPath(dir), { recursive: true })
await writeFile(`${rawPath(dir)}plans.json`, `${JSON.stringify(explained.statements, null, 2)}\n`)
await moveToArchive(rawPath(dir), join(roots.archive, dir))
for (const { statement, firstTouch, repeat } of summary.statements) {
  console.info(
    `${statement}: ${String(repeat.rows)} rows, ${firstTouch.executionMs.toFixed(2)} ms on first touch, ${repeat.executionMs.toFixed(2)} ms repeated, ${repeat.nodes.join(' < ')}`,
  )
}
