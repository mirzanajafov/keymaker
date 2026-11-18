import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { checkArchiveRoom, moveToArchive } from './archive.ts'
import { explainWalk } from './explain.ts'
import { adminUrl, withLab, withCleanup } from './lab.ts'
import { rawPath, roots } from './paths.ts'
import { localDate } from './session.ts'
import { cloneWorld, onAdmin, templateName } from './templates.ts'

const database = 'keymaker_explain'
const dir = `e0/${localDate()}/explain-${new Date().toISOString().replaceAll(':', '-')}`

await checkArchiveRoom(roots.archive)
const explained = await withLab(async (lab) => {
  await onAdmin(adminUrl, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  const url = await cloneWorld(adminUrl, templateName('org-1'), database)
  return withCleanup(
    async () => ({ commit: lab.commit, statements: await explainWalk(url) }),
    async () => {
      await onAdmin(adminUrl, `DROP DATABASE ${database} WITH (FORCE)`)
    },
  )
})
const summary = { commit: explained.commit, statements: explained.statements.map(({ statement, cold, warm }) => ({ statement, cold, warm })) }
const resultFile = join(roots.results, `${dir}.json`)
await mkdir(dirname(resultFile), { recursive: true })
await writeFile(resultFile, `${JSON.stringify(summary, null, 2)}\n`)
await mkdir(rawPath(dir), { recursive: true })
await writeFile(`${rawPath(dir)}plans.json`, `${JSON.stringify(explained.statements, null, 2)}\n`)
await moveToArchive(rawPath(dir), join(roots.archive, dir))
for (const { statement, cold, warm } of summary.statements) {
  console.info(
    `${statement}: ${String(warm.rows)} rows, ${cold.executionMs.toFixed(2)} ms cold, ${warm.executionMs.toFixed(2)} ms warm, ${warm.nodes.join(' < ')}`,
  )
}
