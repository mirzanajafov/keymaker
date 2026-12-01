import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const vitest = '/work/node_modules/.pnpm/vitest@4.1.12_@types+node@2_e6573d1f075a57b62aacfe67a0940089/node_modules/vitest'

function sampled(...processes: string[]): string {
  const input = ['PID RSS COMMAND', ...processes].map((line) => `${line}\n`).join('')
  const { status, stdout, stderr } = spawnSync('awk', ['-f', 'tools/process-rss.awk'], { cwd: repo, input, encoding: 'utf8' })
  if (status !== 0) throw new Error(`awk failed: ${stderr}`)
  return stdout
}

describe("e8.sh's resident memory per driver process", () => {
  it("labels vitest's forked worker by its script, past the values of --require and --conditions", () => {
    const worker = `1184 385024 node --experimental-import-meta-resolve --require ${vitest}/suppress-warnings.cjs --conditions node --conditions development ${vitest}/dist/workers/forks.js`

    expect(sampled(worker)).toBe(' process_1184_forks.js_rss_mib=376')
  })

  it("labels pnpm's corepack shim by its script, not by a module named after it", () => {
    expect(sampled('1069 122880 node /usr/local/bin/pnpm vitest run --config vitest.config.mjs')).toBe(' process_1069_pnpm_rss_mib=120')
  })

  it('labels a TypeScript script past the value of --conditions', () => {
    expect(sampled('2001 65536 node --conditions development proof/src/reverify.ts')).toBe(' process_2001_reverify.ts_rss_mib=64')
  })

  it('labels a script past the loader --import names', () => {
    expect(sampled('2002 65536 node --import ./loader.mjs main.ts')).toBe(' process_2002_main.ts_rss_mib=64')
  })

  it('skips a flag that carries its value after an equals sign', () => {
    expect(sampled('2003 65536 node --require=/x/a.cjs /x/forks.js')).toBe(' process_2003_forks.js_rss_mib=64')
  })

  it('labels any other process by its command, and leaves nothing after the last one', () => {
    expect(sampled('1021 1024 /sbin/docker-init -- sh -c', '1052 2048 sh -c')).toBe(' process_1021_docker-init_rss_mib=1 process_1052_sh_rss_mib=2')
  })
})
