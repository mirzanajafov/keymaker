import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path/posix'
import { checksScript } from './cell.ts'
import { churnScript } from './churn.ts'
import { anchor, experiments, floor, type Run } from './experiments.ts'
import { emptyScript, k6Environment, type K6Script, orgScript } from './k6.ts'
import { writesScript } from './writes.ts'

const [shared] = process.argv.slice(2)
if (shared === undefined) throw new Error('usage: k6-inits.ts <directory the k6 image mounts at the same path>')

const readsDir = join(shared, 'org-questions')
const sampleReads = { questions: [['d_0', 'u_0']], expected: [true], folders: ['f_0'] }

function scriptsOf(run: Run): K6Script[] {
  if ('check' in run) return [checksScript(run.check)]
  if ('write' in run) return [writesScript(run.write)]
  if ('churn' in run) return [churnScript(run.churn)]
  if ('empty' in run) return [emptyScript(run.empty, floor.rate, floor.seconds)]
  const { ladder } = run
  return 'org' in ladder
    ? ladder.rates.map((rate) => orgScript({ ...ladder.org, rate }, readsDir))
    : ladder.rates.map((rate) => checksScript({ ...ladder.cell, rate }))
}

const quoted = (text: string) => `'${text}'`
const scripts = [checksScript(anchor), ...experiments.flatMap(({ runs }) => runs.flatMap(scriptsOf))]
const distinct = [...new Map(scripts.map((k6) => [`${k6.script} ${Object.keys(k6Environment(k6)).sort().join(' ')}`, k6])).values()]
const checks = distinct.flatMap((k6) => [
  `echo ${quoted(`${k6.script} with ${Object.keys(k6.settings).join(', ')}`)}`,
  [
    'k6 inspect',
    ...Object.entries(k6Environment(k6)).map(([name, value]) => `-e ${quoted(`${name}=${value}`)}`),
    quoted(join(shared, 'scripts', k6.script)),
    '> /dev/null',
  ].join(' '),
])

await mkdir(readsDir, { recursive: true })
await cp(new URL('../k6/', import.meta.url), join(shared, 'scripts'), { recursive: true })
await Promise.all(Object.entries(sampleReads).map(([name, list]) => writeFile(join(readsDir, `${name}.json`), JSON.stringify(list))))
await writeFile(join(shared, 'inspect.sh'), ['set -e', ...checks, ''].join('\n'))
console.info(`${String(distinct.length)} k6 starts to check, in ${join(shared, 'inspect.sh')}`)
