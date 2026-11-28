import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { clockReference, type ContainerMemory, labBusyCores, noiseDuring, quietDuring, quietLimits, type RunQuiet, sessionVerdict } from '../src/quiet.ts'
import { generatorNotValidBecause } from '../src/stage.ts'
import { parseVmReading, type VmSample, vmSamples } from '../src/vm.ts'
import type { WindowsSample, WindowsState } from '../src/windows.ts'
import { aGeneratorMemory } from './builders.ts'

const intervalMs = 5000

const aWindowsSample = (at: number, overrides: Partial<WindowsSample> = {}): WindowsSample => ({
  at,
  receivedAt: at,
  processorPerformance: 150,
  outsideVmPercent: 2,
  vmCores: 1,
  availableMb: 9000,
  ...overrides,
})

const aVmSample = (at: number, overrides: Partial<VmSample> = {}): VmSample => ({
  at,
  vmCores: 1,
  othersCores: 0.1,
  unattributedCores: 0.05,
  busiestOther: undefined,
  othersVanished: false,
  othersIoMBps: 0.2,
  cpuSome: 0.5,
  ioSome: 0.5,
  labMemory: {},
  labMemoryCounters: {},
  ...overrides,
})

const aState = (overrides: Partial<WindowsState> = {}): WindowsState => ({
  pluggedIn: true,
  powerMode: 'best performance',
  maxProcessorState: 100,
  maxProcessorStateClass1: 100,
  freeDiskCGb: 30,
  busy: [],
  browsers: [],
  ...overrides,
})

const everyInterval = (count: number) => Array.from({ length: count }, (_, n) => n * intervalMs)

function samplesOver(count: number): [WindowsSample[], VmSample[]] {
  const times = everyInterval(count)
  return [times.map((at) => aWindowsSample(at)), times.map((at) => aVmSample(at))]
}

function aQuietRun(overrides: Partial<RunQuiet> = {}): RunQuiet {
  const [windows, vm] = samplesOver(14)
  return { ...quietDuring(windows, vm, { startedAt: 0, endedAt: 65_000 }, intervalMs), ...overrides }
}

describe('a run on a quiet laptop', () => {
  it('counts a sample only when the interval it reports lies inside the run, and keeps each lab container peak memory', () => {
    const quiet = quietDuring(
      [
        aWindowsSample(0, { outsideVmPercent: 90 }),
        aWindowsSample(5000, { outsideVmPercent: 2 }),
        aWindowsSample(10_000, { outsideVmPercent: 6 }),
        aWindowsSample(15_000),
      ],
      [
        aVmSample(0, { labMemory: { keymaker: 900 } }),
        aVmSample(5000, { labMemory: { keymaker: 300, postgres: 50 } }),
        aVmSample(10_000, { labMemory: { keymaker: 200 } }),
      ],
      { startedAt: 0, endedAt: 10_000 },
      intervalMs,
    )

    expect(quiet).toMatchObject({
      windowsSamples: 2,
      vmSamples: 2,
      outsideVmMeanPercent: 4,
      outsideVmMaxPercent: 6,
      labMemoryPeak: { keymaker: 300, postgres: 50 },
    })
  })

  it("counts each lab container's limit hits, OOMs and stalls from the reading before the run to its last inside, and keeps its largest anonymous memory", () => {
    const counters = (anon: number, max: number, oomKill: number, stall: number) => ({
      k6: { anon, max, oom: 0, oom_kill: oomKill, pressure_full: stall, limit: 3 * 2 ** 30, peak: anon + 2000 },
    })
    const quiet = quietDuring(
      [],
      [
        aVmSample(0, { labMemoryCounters: counters(100, 4, 0, 1000) }),
        aVmSample(5000, { labMemoryCounters: counters(900, 6, 0, 1000) }),
        aVmSample(10_000, { labMemoryCounters: counters(700, 9, 1, 413_000) }),
        aVmSample(15_000, { labMemoryCounters: counters(5000, 99, 2, 999_000) }),
      ],
      { startedAt: 0, endedAt: 10_000 },
      intervalMs,
    )

    expect(quiet.labContainerMemory).toEqual({
      k6: { limitBytes: 3 * 2 ** 30, anonPeakBytes: 900, peakSinceStartBytes: 2700, limitHits: 5, ooms: 0, oomKills: 1, fullStallUsec: 412_000 },
    })
  })

  it('counts a stall that lands between the start of the measured part and the first sample wholly inside it, so the run comes out not valid', () => {
    const stalled = (stall: number) => ({ k6: { anon: 100, max: 0, oom: 0, oom_kill: 0, pressure_full: stall, limit: 3 * 2 ** 30, peak: 200 } })
    const quiet = quietDuring(
      [],
      [
        aVmSample(0, { labMemoryCounters: stalled(0) }),
        aVmSample(5000, { labMemoryCounters: stalled(300_000) }),
        aVmSample(10_000, { labMemoryCounters: stalled(300_000) }),
        aVmSample(15_000, { labMemoryCounters: stalled(300_000) }),
      ],
      { startedAt: 2000, endedAt: 12_000 },
      intervalMs,
    )

    expect(quiet.vmSamples).toBe(1)
    expect(quiet.labContainerMemory.k6?.fullStallUsec).toBe(300_000)
    expect(quiet.measuredMs).toBe(10_000)
    expect(generatorNotValidBecause({ generatorMemory: quiet.labContainerMemory.k6, measuredMs: quiet.measuredMs })).toContain(
      '300.0 ms with every task stalled against 10.0 ms allowed',
    )
  })

  it('keeps a run whose load generator only reached its limit, page cache taken back there, and refuses one with an OOM, a kill or no reading of it', () => {
    const memory = (overrides: Partial<ContainerMemory>) => ({
      generatorMemory: aGeneratorMemory({ limitBytes: 1536 * 2 ** 20, anonPeakBytes: 1400 * 2 ** 20, ...overrides }),
      measuredMs: 70_000,
    })

    expect(generatorNotValidBecause(memory({ limitHits: 40 }))).toBeUndefined()
    expect(generatorNotValidBecause(memory({ oomKills: 1 }))).toContain('1 OOM kills')
    expect(generatorNotValidBecause(memory({ ooms: 2, limitBytes: undefined }))).toContain('under no limit')
    expect(generatorNotValidBecause({ generatorMemory: undefined, measuredMs: 70_000 })).toBe(
      "the load generator's memory wasn't read during the measured part",
    )
  })

  it('refuses a run only once every task of the load generator stalled on memory for more than a thousandth of the measured part', () => {
    const stalled = (fullStallUsec: number) => generatorNotValidBecause({ generatorMemory: aGeneratorMemory({ fullStallUsec }), measuredMs: 70_000 })

    expect(stalled(69_999)).toBeUndefined()
    expect(stalled(70_000)).toBeUndefined()
    expect(stalled(70_001)).toContain('70.0 ms with every task stalled against 70.0 ms allowed')
    expect(stalled(4000)).toBeUndefined()
    expect(stalled(343_500)).toBe(
      'the load generator ran short of memory (0 OOMs, 0 OOM kills, 343.5 ms with every task stalled against 70.0 ms allowed, 600 MiB anonymous under a 3072 MiB limit)',
    )
  })

  it('has no noise when every reading is under its limit', () => {
    expect(noiseDuring(aQuietRun(), 150)).toEqual([])
  })

  it('names each limit a run breaks', () => {
    const noise = noiseDuring(
      aQuietRun({
        outsideVmMeanPercent: 12,
        outsideVmMaxPercent: 30,
        othersCoresMax: 0.25,
        othersIoMBpsMax: 3,
        processorPerformanceMean: 120,
      }),
      150,
    )

    expect(noise).toEqual([
      'Windows outside the VM averaged 12.0% of the machine',
      'Windows outside the VM reached 30.0% of the machine',
      'the VM outside the lab reached 0.25 cores',
      'the VM outside the lab reached 3.0 MB/s of IO',
      'the clock averaged 120% of base against 150% for the same cell in the first session that stood',
    ])
  })

  it("refuses a burst outside the lab that one sample carries, however low it leaves the mean, since that sample can own a light cell's p99", () => {
    const times = everyInterval(14)
    const burst = (peak: number) =>
      noiseDuring(
        quietDuring(
          times.map((at) => aWindowsSample(at)),
          times.map((at) => aVmSample(at, { othersCores: at === 30_000 ? peak : 0.01 })),
          { startedAt: 0, endedAt: 65_000 },
          intervalMs,
        ),
      )

    expect(burst(0.45)).toEqual(['the VM outside the lab reached 0.45 cores'])
    expect(burst(0.2)).toEqual([])
  })

  it('stops judging a run in which a cgroup outside the lab went away, since its last interval is lost', () => {
    const times = everyInterval(14)
    const quiet = quietDuring(
      times.map((at) => aWindowsSample(at)),
      times.map((at) => aVmSample(at, { othersCores: at === 30_000 ? 0.5 : 0.01, othersVanished: at === 30_000 })),
      { startedAt: 0, endedAt: 65_000 },
      intervalMs,
    )

    expect(noiseDuring(quiet)).toEqual(['a cgroup outside the lab went away during the run, so the load outside the lab in its last interval is unknown'])
  })

  it(`doesn't judge a run with fewer than ${String(quietLimits.minSamples)} samples`, () => {
    const [windows, vm] = samplesOver(6)
    const short = quietDuring(windows, vm, { startedAt: 0, endedAt: 30_000 }, intervalMs)

    expect(noiseDuring(short)).toEqual([`only 5 samples fell inside the run, and its means count from ${String(quietLimits.minSamples)}`])
  })
})

describe("the load outside the lab at a run's peak", () => {
  it('keeps the peak sample inside the run for the raw record, with the busiest other cgroup and whether it broke the limit', () => {
    const peakOf = (vm: VmSample[]) =>
      quietDuring(
        vm.map(({ at }) => aWindowsSample(at)),
        vm,
        { startedAt: 0, endedAt: 15_000 },
        intervalMs,
      ).outsidePeak
    const vm = [
      aVmSample(0, { othersCores: 0.9, busiestOther: { cgroup: '/docker', cores: 0.85 } }),
      aVmSample(5000, { othersCores: 0.2, busiestOther: { cgroup: '/init.scope', cores: 0.18 } }),
      aVmSample(10_000, { othersCores: 0.5, busiestOther: { cgroup: '/docker', cores: 0.46 } }),
      aVmSample(15_000, { othersCores: 0.02 }),
    ]

    expect(peakOf(vm)).toEqual({ at: new Date(10_000).toISOString(), othersCores: 0.5, overLimit: true, busiest: { cgroup: '/docker', cores: 0.46 } })
    expect(peakOf(vm.slice(0, 2))).toEqual({
      at: new Date(5000).toISOString(),
      othersCores: 0.2,
      overLimit: false,
      busiest: { cgroup: '/init.scope', cores: 0.18 },
    })
    expect(peakOf(vm.slice(0, 1))).toBeUndefined()
  })
})

describe('the clock rule', () => {
  it('counts the service over the measured window and Postgres over the whole k6 run as the lab kept busy', () => {
    expect(labBusyCores(42_000_000, 70_000, 22_000_000, 88_000)).toBeCloseTo(0.85)
  })

  it("judges a run on the same cell's clock only when the run kept the lab at least half a core busy", () => {
    expect(clockReference(168, 0.85)).toBe(168)
    expect(clockReference(168, 0.1)).toBeUndefined()
    expect(clockReference(undefined, 0.85)).toBeUndefined()
  })
})

describe('the check before a session', () => {
  it('lets a quiet laptop start, ignoring Docker, the VM, its WSL plumbing and the terminal', () => {
    const busy = [
      { name: 'vmmemWSL', percentOfMachine: 20 },
      { name: 'com.docker.backend', percentOfMachine: 2 },
      { name: 'wslrelay', percentOfMachine: 1.1 },
      { name: 'Docker Desktop', percentOfMachine: 1.5 },
      { name: 'WindowsTerminal', percentOfMachine: 1.2 },
    ]

    expect(sessionVerdict(aState({ busy }), aWindowsSample(0), aVmSample(0), [])).toEqual({ setup: [], noise: [], wait: [], notes: [] })
  })

  it('also ignores the processes this machine names as expected, adding up their instances first', () => {
    const busy = [
      { name: 'Watcher', percentOfMachine: 0.6 },
      { name: 'Watcher#1', percentOfMachine: 0.5 },
    ]

    expect(sessionVerdict(aState({ busy }), aWindowsSample(0), aVmSample(0), ['watcher']).noise).toEqual([])
    expect(sessionVerdict(aState({ busy }), aWindowsSample(0), aVmSample(0), []).noise).toEqual([
      'these Windows processes use more than 1% of the machine: watcher at 1.1%',
    ])
  })

  it('counts a laptop on battery or short of disk as its setup, and other work, low memory or pressure as noise that may pass', () => {
    const verdict = sessionVerdict(
      aState({ pluggedIn: false, freeDiskCGb: 9.5, busy: [{ name: 'chrome#2', percentOfMachine: 4 }] }),
      aWindowsSample(0, { availableMb: 5 * 1024 }),
      aVmSample(0, { cpuSome: 7, ioSome: 5 }),
      [],
    )

    expect(verdict.setup).toEqual(['the laptop is on battery', 'C: has 9.5 GB free, under 10 GB'])
    expect(verdict.noise).toEqual([
      'these Windows processes use more than 1% of the machine: chrome at 4.0%',
      '5.0 GB of memory is free, under 6.5 GB',
      "the VM's CPU pressure (some avg10) is 7%",
      "the VM's IO pressure (some avg10) is 5%",
    ])
  })

  it("adds up a process's instances before the 1% rule, and counts any Hyper-V VM but WSL's as other work", () => {
    const renderers = Array.from({ length: 4 }, (_, n) => ({ name: `chrome#${String(n + 1)}`, percentOfMachine: 0.6 }))
    const verdict = sessionVerdict(aState({ busy: [...renderers, { name: 'vmmem', percentOfMachine: 3 }] }), aWindowsSample(0), aVmSample(0), [])

    expect(verdict.noise).toEqual(['these Windows processes use more than 1% of the machine: chrome at 2.4%, vmmem at 3.0%'])
  })

  it('waits for Windows maintenance instead of refusing, and names a browser left in the background', () => {
    const verdict = sessionVerdict(
      aState({
        busy: [
          { name: 'MsMpEng', percentOfMachine: 0.7 },
          { name: 'MsMpEng#1', percentOfMachine: 0.7 },
          { name: 'TiWorker', percentOfMachine: 3 },
        ],
        browsers: ['msedge'],
      }),
      aWindowsSample(0),
      aVmSample(0),
      [],
    )

    expect(verdict).toEqual({
      setup: [],
      noise: [],
      wait: ['Windows maintenance is running: msmpeng at 1.4%, tiworker at 3.0%'],
      notes: ['still running in the background: msedge'],
    })
  })
})

describe('the load outside the lab, on recorded VM samples', () => {
  const recorded = (name: string) => {
    const lines: unknown = JSON.parse(readFileSync(new URL(`./recordings/${name}.json`, import.meta.url), 'utf8'))
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw new Error(`${name}.json isn't a list of the sampler's lines`)
    const vm = vmSamples(lines.flatMap((line, index) => parseVmReading(line, index * intervalMs) ?? []))
    return quietDuring(
      vm.map(({ at }) => aWindowsSample(at)),
      vm,
      { startedAt: 0, endedAt: vm.at(-1)?.at ?? 0 },
      intervalMs,
    )
  }

  it('refuses a busy neighbour container, which runs in a cgroup of its own', () => {
    const quiet = recorded('vm-neighbour')

    expect(noiseDuring(quiet)).toEqual(expect.arrayContaining([expect.stringContaining('the VM outside the lab reached')]))
    expect(quiet.othersCoresMax).toBeGreaterThan(0.95)
  })

  it("lets A's heaviest write run through, counting the kernel's work for its flushes as unattributed rather than outside the lab", () => {
    const quiet = recorded('vm-write-64x100')

    expect(noiseDuring(quiet)).toEqual([])
    expect(quiet.othersCoresMean).toBeLessThan(0.05)
    expect(quiet.unattributedCoresMean).toBeGreaterThan(0.25)
  })
})
