import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const vitest = '/work/node_modules/.pnpm/vitest@4.1.12_@types+node@2_e6573d1f075a57b62aacfe67a0940089/node_modules/vitest'

function awkOn(program: string, lines: string[]): string {
  const input = lines.map((line) => `${line}\n`).join('')
  const { status, stdout, stderr } = spawnSync('awk', ['-f', program], { cwd: repo, input, encoding: 'utf8' })
  if (status !== 0) throw new Error(`awk failed on ${program}: ${stderr}`)
  return stdout
}

function sampled(...processes: string[]): string {
  return awkOn('tools/process-rss.awk', ['PID RSS COMMAND', ...processes])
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

describe("e8.sh's driver cgroup memory", () => {
  it('keeps the six memory.stat sizes in MiB and every memory.events count, in the order the files list them', () => {
    const memoryStat = [
      'anon 3024093184',
      'file 113246208',
      'kernel 76546048',
      'kernel_stack 1179648',
      'shmem 0',
      'file_mapped 4096',
      'anon_thp 0',
      'inactive_file 85983232',
      'active_file 27262976',
    ]
    const memoryEvents = ['low 0', 'high 0', 'max 2128', 'oom 0', 'oom_kill 0', 'oom_group_kill 0']
    const fields = [
      ' driver_anon_mib=2884',
      ' driver_file_mib=108',
      ' driver_kernel_mib=73',
      ' driver_shmem_mib=0',
      ' driver_inactive_file_mib=82',
      ' driver_active_file_mib=26',
      ' driver_events_low=0',
      ' driver_events_high=0',
      ' driver_events_max=2128',
      ' driver_events_oom=0',
      ' driver_events_oom_kill=0',
      ' driver_events_oom_group_kill=0',
    ]

    expect(awkOn('tools/cgroup-memory.awk', [...memoryStat, ...memoryEvents])).toBe(fields.join(''))
  })
})
