import { cp, writeFile } from 'node:fs/promises'
import { join } from 'node:path/posix'
import { k6Environment } from './k6.ts'
import { oracleQuestionsOf, orgReadsPlan, readsFilesOf, writeReadsFiles } from './org.ts'
import { sessionScripts } from './scripts.ts'
import type { OrgSizes } from './worlds.ts'

const [shared] = process.argv.slice(2)
if (shared === undefined) throw new Error('usage: k6-inits.ts <directory the k6 image mounts at the same path>')

const readsDir = join(shared, 'org-questions')
const sampleOrg: OrgSizes = { users: 200, groups: 50, folders: 100, documents: 1000 }
const plan = orgReadsPlan({ questions: 100, askings: [], hot: true }, sampleOrg)
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
const scripts = sessionScripts(readsDir)
const starts = scripts.flatMap((k6) => [
  `echo ${quoted(
    `${k6.script} with ${Object.entries(k6.settings)
      .map(([name, value]) => `${name}=${value}`)
      .join(' ')}`,
  )}`,
  [
    'k6 inspect --execution-requirements',
    ...Object.entries(k6Environment(k6)).map(([name, value]) => `-e ${quoted(`${name}=${value}`)}`),
    quoted(join(shared, 'scripts', k6.script)),
    '> /dev/null',
  ].join(' '),
])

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
