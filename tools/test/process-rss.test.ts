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
  it("labels vitest's forked worker by its script, past the value of --require and the --conditions values", () => {
    const worker = `1184 385024 node --experimental-import-meta-resolve --require ${vitest}/suppress-warnings.cjs --conditions node --conditions development ${vitest}/dist/workers/forks.js`

    expect(sampled(worker)).toBe(' process_1184_forks.js_rss_mib=376')
  })

  it('labels vitest itself by its script', () => {
    const runner = `1136 237568 node ${vitest}/vitest.mjs run --project e8 proof/test/long-run.e8.test.ts --reporter=verbose`

    expect(sampled(runner)).toBe(' process_1136_vitest.mjs_rss_mib=232')
  })

  it('labels a node process that names no script file by its first argument past the flags', () => {
    const pnpm = '1069 122880 node /usr/local/bin/pnpm vitest run --project e8 proof/test/long-run.e8.test.ts --reporter=verbose'

    expect(sampled(pnpm)).toBe(' process_1069_pnpm_rss_mib=120')
  })

  it('labels any other process by its command, and leaves nothing after the last one', () => {
    expect(sampled('1021 1024 /sbin/docker-init -- sh -c', '1052 2048 sh -c')).toBe(' process_1021_docker-init_rss_mib=1 process_1052_sh_rss_mib=2')
  })
})
