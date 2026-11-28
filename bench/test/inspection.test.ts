import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { anchor } from '../src/experiments.ts'
import { inspectionOf } from '../src/inspection.ts'
import { checksScript } from '../src/scripts.ts'

const recorded: unknown = JSON.parse(readFileSync(new URL('./recordings/k6-inspect-check.json', import.meta.url), 'utf8'))
if (!Array.isArray(recorded) || !recorded.every((line) => typeof line === 'string')) throw new Error("the k6 inspect recording isn't a list of lines")
const inspectOutput = recorded.join('\n')

const spiceDbCheck = checksScript({
  ...anchor,
  switches: { checkCaches: true, groupMode: 'walk', quantumMs: 1000 },
  spiceDb: { transport: 'grpc', setup: 'matched' },
})

function inspectedAs(output: string): { lines: string[]; status: number | null; printed: string } {
  const inspected = join(mkdtempSync(join(tmpdir(), 'inspection-')), 'inspected.json').replaceAll('\\', '/')
  writeFileSync(inspected, output)
  const lines = inspectionOf(spiceDbCheck, '/shared/scripts', inspected)
  const { status, stdout } = spawnSync('sh', ['-c', lines.slice(2).join('\n')], { encoding: 'utf8' })
  return { lines, status, printed: stdout }
}

describe("ci.sh's inspection of a k6 start", () => {
  it("passes k6 1.8.2's own output for a check start, whose connect phase covers the 251 VUs k6 plans beside the scenarios' own maxVUs", () => {
    const { lines, status } = inspectedAs(inspectOutput)

    expect(lines[1]).toMatch(/^k6 inspect --execution-requirements .* '\/shared\/scripts\/check.ts' > '.*\/inspected.json'$/)
    expect(status).toBe(0)
  })

  it('fails a start whose connect phase covers fewer VUs than k6 plans, and passes one with no connect phase', () => {
    const missed = inspectedAs(inspectOutput.replace('      "vus": 251,', '      "vus": 250,'))
    const unconnected = inspectedAs(inspectOutput.replace('    "connect": {', '    "setup": {'))

    expect(missed).toMatchObject({ status: 1, printed: 'its connect phase covers 250 VUs, and k6 plans 251\n' })
    expect(unconnected.status).toBe(0)
  })
})
