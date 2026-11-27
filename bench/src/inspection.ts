import { join } from 'node:path/posix'
import { k6Environment, type K6Script } from './k6.ts'

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

const inspected = '/tmp/inspected.json'

export function inspectionOf(k6: K6Script, scriptsDir: string): string[] {
  const named = `${k6.script} with ${Object.entries(k6.settings)
    .map(([name, value]) => `${name}=${value}`)
    .join(' ')}`
  return [
    `echo ${quoted(named)}`,
    [
      'k6 inspect --execution-requirements',
      ...Object.entries(k6Environment(k6)).map(([name, value]) => `-e ${quoted(`${name}=${value}`)}`),
      quoted(join(scriptsDir, k6.script)),
      `> ${inspected}`,
    ].join(' '),
    `pool=$(awk '/"connect": \\{/ { inside = 1 } inside && /"vus":/ { gsub(/[^0-9]/, ""); print; exit }' ${inspected})`,
    `planned=$(sed -n 's/.*"maxVUs": *\\([0-9]*\\).*/\\1/p' ${inspected})`,
    `if grep -q '"connect": {' ${inspected}; then [ -n "$pool" ] && [ "$pool" = "$planned" ] || { echo "its connect phase covers $pool VUs, and k6 plans $planned"; exit 1; }; fi`,
  ]
}
