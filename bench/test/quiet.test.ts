import { describe, expect, it } from 'vitest'
import { noiseDuring, quietDuring, quietLimits, type RunQuiet, sessionVerdict } from '../src/quiet.ts'
import type { VmSample } from '../src/vm.ts'
import type { WindowsSample, WindowsState } from '../src/windows.ts'

const aWindowsSample = (at: number, overrides: Partial<WindowsSample> = {}): WindowsSample => ({
  at,
  processorPerformance: 150,
  outsideVmPercent: 2,
  availableMb: 9000,
  ...overrides,
})

const aVmSample = (at: number, overrides: Partial<VmSample> = {}): VmSample => ({
  at,
  othersCores: 0.1,
  othersIoMBps: 0.2,
  cpuSome: 0.5,
  ioSome: 0.5,
  labMemory: {},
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

const everyFiveSeconds = (count: number) => Array.from({ length: count }, (_, n) => n * 5000)

function aQuietRun(overrides: Partial<RunQuiet> = {}): RunQuiet {
  const times = everyFiveSeconds(13)
  return {
    ...quietDuring(
      times.map((at) => aWindowsSample(at)),
      times.map((at) => aVmSample(at)),
      { startedAt: 0, endedAt: 60_000 },
    ),
    ...overrides,
  }
}

describe('a run on a quiet laptop', () => {
  it('counts only the samples inside the run, and keeps each lab container peak memory', () => {
    const quiet = quietDuring(
      [aWindowsSample(-5000, { outsideVmPercent: 90 }), aWindowsSample(0), aWindowsSample(5000, { outsideVmPercent: 6 })],
      [
        aVmSample(0, { labMemory: { keymaker: 100 } }),
        aVmSample(5000, { labMemory: { keymaker: 300, postgres: 50 } }),
        aVmSample(10_000, { labMemory: { keymaker: 200 } }),
      ],
      { startedAt: 0, endedAt: 10_000 },
    )

    expect(quiet).toMatchObject({
      windowsSamples: 2,
      vmSamples: 3,
      outsideVmMeanPercent: 4,
      outsideVmMaxPercent: 6,
      labMemoryPeak: { keymaker: 300, postgres: 50 },
    })
  })

  it('has no noise when every reading is under its limit', () => {
    expect(noiseDuring(aQuietRun(), 150)).toEqual([])
  })

  it('names each limit a run breaks', () => {
    const noise = noiseDuring(
      aQuietRun({
        outsideVmMeanPercent: 12,
        outsideVmMaxPercent: 30,
        othersCoresMean: 1,
        othersCoresMax: 3,
        othersIoMBpsMax: 3,
        processorPerformanceMean: 120,
      }),
      150,
    )

    expect(noise).toEqual([
      'Windows outside the VM averaged 12.0% of the machine',
      'Windows outside the VM reached 30.0% of the machine',
      'the VM outside the lab averaged 1.00 cores',
      'the VM outside the lab reached 3.00 cores',
      'the VM outside the lab reached 3.0 MB/s of IO',
      "the clock averaged 120% of base against 150% at the session's start",
    ])
  })

  it(`doesn't judge a run with fewer than ${String(quietLimits.minSamples)} samples`, () => {
    const times = everyFiveSeconds(6)
    const short = quietDuring(
      times.map((at) => aWindowsSample(at)),
      times.map((at) => aVmSample(at)),
      { startedAt: 0, endedAt: 30_000 },
    )

    expect(noiseDuring(short)).toEqual([`only 6 samples fell inside the run, and its means count from ${String(quietLimits.minSamples)}`])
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

    expect(sessionVerdict(aState({ busy }), aWindowsSample(0), aVmSample(0))).toEqual({ refuse: [], wait: [], notes: [] })
  })

  it('refuses a laptop on battery, busy with other work, short of memory or disk, or under pressure', () => {
    const verdict = sessionVerdict(
      aState({ pluggedIn: false, freeDiskCGb: 9.5, busy: [{ name: 'chrome#2', percentOfMachine: 4 }] }),
      aWindowsSample(0, { availableMb: 5 * 1024 }),
      aVmSample(0, { cpuSome: 7, ioSome: 5 }),
    )

    expect(verdict.refuse).toEqual([
      'the laptop is on battery',
      'these Windows processes use more than 1% of the machine: chrome#2 at 4.0%',
      '5.0 GB of memory is free, under 6.5 GB',
      "the VM's CPU pressure (some avg10) is 7%",
      "the VM's IO pressure (some avg10) is 5%",
      'C: has 9.5 GB free, under 10 GB',
    ])
  })

  it('waits for Windows maintenance instead of refusing, and names a browser left in the background', () => {
    const verdict = sessionVerdict(
      aState({
        busy: [
          { name: 'MsMpEng', percentOfMachine: 6 },
          { name: 'TiWorker', percentOfMachine: 3 },
        ],
        browsers: ['msedge'],
      }),
      aWindowsSample(0),
      aVmSample(0),
    )

    expect(verdict).toEqual({
      refuse: [],
      wait: ['Windows maintenance is running: MsMpEng at 6.0%, TiWorker at 3.0%'],
      notes: ['still running in the background: msedge'],
    })
  })
})
