import { cp, writeFile } from 'node:fs/promises'
import { join } from 'node:path/posix'
import { inspectionOf } from './inspection.ts'
import { oracleQuestionsOf, orgReadsPlan, readsFilesOf, writeReadsFiles } from './org.ts'
import { inspectedScripts } from './scripts.ts'
import type { OrgSizes } from './worlds.ts'

const [shared] = process.argv.slice(2)
if (shared === undefined) throw new Error('usage: k6-inits.ts <directory the k6 image mounts at the same path>')

const readsDir = join(shared, 'org-questions')
const sampleOrg: OrgSizes = { users: 200, groups: 50, folders: 100, documents: 1000 }
const plan = orgReadsPlan({ questions: 100, askings: [], hot: true }, sampleOrg)
const scripts = inspectedScripts(readsDir)
const starts = scripts.flatMap((k6) => inspectionOf(k6, join(shared, 'scripts'), join(shared, 'inspected.json')))

await writeReadsFiles(
  readsDir,
  readsFilesOf(
    plan,
    oracleQuestionsOf(plan).map(() => true),
  ),
)
await cp(new URL('../k6/', import.meta.url), join(shared, 'scripts'), { recursive: true })
await writeFile(join(shared, 'inspect.sh'), ['set -e', ...starts, ''].join('\n'))
console.info(`${String(scripts.length)} k6 starts to check, in ${join(shared, 'inspect.sh')}`)
