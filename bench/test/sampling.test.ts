import { describe, expect, it } from 'vitest'
import type { Sampler } from '../src/sampler.ts'
import type { SessionVerdict } from '../src/quiet.ts'
import { judgedStart, sampledPast, type StartLook, waitForQuiet } from '../src/sampling.ts'
import type { VmReading } from '../src/vm.ts'
import type { WindowsSample } from '../src/windows.ts'

function aSampler<T>(samples: T[]): Sampler<T> {
  return { samples, failure: () => undefined, stop: () => Promise.resolve() }
}

describe('judging a run', () => {
  it("waits for the samples that cover the run's end, which typeperf only finishes printing when its next line starts", async () => {
    const windowsSamples = [{ at: 1000 }]
    setTimeout(() => windowsSamples.push({ at: 6000 }), 50)

    await expect(sampledPast({ windows: aSampler(windowsSamples), vm: aSampler([{ at: 6000 }]) }, 5000, 1000)).resolves.toBeUndefined()
  })

  it('gives up naming the time when no sample past it comes', async () => {
    await expect(sampledPast({ windows: aSampler([{ at: 1000 }]), vm: aSampler([{ at: 6000 }]) }, 5000, 300)).rejects.toThrow(
      `the samplers had nothing from after ${new Date(5000).toISOString()}`,
    )
  })
})

describe('starting a session', () => {
  const windows = { pluggedIn: true, powerMode: 'best performance', maxProcessorState: 100, maxProcessorStateClass1: 100, freeDiskCGb: 40, browsers: [] }
  const quiet: SessionVerdict = { setup: [], noise: [], wait: [], notes: [] }
  const busy: SessionVerdict = { ...quiet, noise: ['these Windows processes use more than 1% of the machine: chrome at 1.3%'] }
  const maintenance: SessionVerdict = { ...quiet, wait: ['Windows maintenance is running: tiworker at 3.0%'] }
  const both: SessionVerdict = { ...busy, wait: maintenance.wait }

  function aStart(verdictOf: (look: number, at: number) => SessionVerdict) {
    let time = 0
    const recorded: (readonly StartLook[])[] = []
    const looksSince: number[] = []
    const said: string[] = []
    const start = waitForQuiet({
      now: () => time,
      pause: (ms) => {
        time += ms
        return Promise.resolve()
      },
      look: (since) => {
        looksSince.push(since)
        return Promise.resolve({ verdict: verdictOf(looksSince.length - 1, since), windows })
      },
      record: (looks) => {
        recorded.push([...looks])
        return Promise.resolve()
      },
      say: (line) => said.push(line),
    })
    return { start, recorded, looksSince, said }
  }

  it('starts on a first clean look, having waited nothing and said nothing', async () => {
    const { start, recorded, said } = aStart(() => quiet)

    await expect(start).resolves.toEqual({ windows, notes: [], waitedMs: 0, looks: 1 })
    expect([recorded.length, said]).toEqual([1, []])
  })

  it('waits out noise that passes, looking every 10 s, and keeps every look in the raw record but only their count in the session', async () => {
    const { start, recorded, looksSince, said } = aStart((_, at) => (at < 20_000 ? busy : quiet))

    await expect(start).resolves.toMatchObject({ waitedMs: 20_000, looks: 3 })
    expect(looksSince).toEqual([0, 10_000, 20_000])
    expect(recorded.at(-1)?.map(({ noise }) => noise)).toEqual([busy.noise, busy.noise, []])
    expect(said).toEqual([`waiting 10 s: ${busy.noise.join(', ')}`, `waiting 10 s: ${busy.noise.join(', ')}`])
  })

  it('refuses noise still there after 3 minutes, naming it, with every look already recorded', async () => {
    const { start, recorded } = aStart(() => busy)

    await expect(start).rejects.toThrow(`the laptop stayed too busy for a session for 3 minutes:\n- ${busy.noise.join('')}`)
    expect(recorded.at(-1)).toHaveLength(19)
  })

  it('times noise from its first look even when maintenance alone comes between, so it can not stretch past 3 minutes that way', async () => {
    const { start, looksSince } = aStart((look) => (look % 2 === 0 ? busy : maintenance))

    await expect(start).rejects.toThrow('the laptop stayed too busy for a session for 3 minutes')
    expect(looksSince).toEqual([0, 10_000, 70_000, 80_000, 140_000, 150_000, 210_000])
  })

  it('looks every minute while only maintenance runs, and every 10 s once noise comes', async () => {
    const { start, looksSince } = aStart((look) => (look < 2 ? maintenance : busy))

    await expect(start).rejects.toThrow('the laptop stayed too busy')
    expect(looksSince.slice(0, 5)).toEqual([0, 60_000, 120_000, 130_000, 140_000])
  })

  it('lets noise beside maintenance wait as long as maintenance may, then names both', async () => {
    const { start, looksSince } = aStart(() => both)

    await expect(start).rejects.toThrow(`the laptop was still busy after 30 minutes:\n- ${busy.noise.join('')}\n- ${maintenance.wait.join('')}`)
    expect([looksSince.length, looksSince.at(-1)]).toEqual([181, 1_800_000])
  })

  it('judges noise before the 30-minute cap when maintenance has gone by then', async () => {
    const { start } = aStart((_, at) => (at < 1_800_000 ? both : busy))

    await expect(start).rejects.toThrow('the laptop stayed too busy for a session for 3 minutes')
  })

  it('gives up on maintenance at 30 minutes, on the look that reaches it', async () => {
    const { start, looksSince } = aStart(() => maintenance)

    await expect(start).rejects.toThrow(`the laptop was still busy after 30 minutes:\n- ${maintenance.wait.join('')}`)
    expect([looksSince.length, looksSince.at(-1)]).toEqual([31, 1_800_000])
  })

  it('refuses a laptop that is not set up at once, after recording the look', async () => {
    const { start, recorded } = aStart(() => ({ ...busy, setup: ['the laptop is on battery'] }))

    await expect(start).rejects.toThrow('the laptop is not set up for a session:\n- the laptop is on battery')
    expect(recorded).toHaveLength(1)
  })
})

describe('judging a start', () => {
  const state = {
    pluggedIn: true,
    powerMode: 'best performance',
    maxProcessorState: 100,
    maxProcessorStateClass1: 100,
    freeDiskCGb: 40,
    busy: [],
    browsers: [],
  }
  const aWindowsSample = (at: number): WindowsSample => ({ at, receivedAt: at, processorPerformance: 150, outsideVmPercent: 2, vmCores: 1, availableMb: 9000 })
  const aReading = (at: number): VmReading => ({
    at,
    uptimeSeconds: at / 1000,
    busyTicks: at,
    diskSectors: 0,
    labUsec: 0,
    labIoBytes: 0,
    cpuSome: 0,
    ioSome: 0,
    othersUsec: 0,
    othersUsecByCgroup: {},
    labMemory: {},
    labMemoryCounters: {},
  })

  it('waits for samples taken after the look began, and gives up on a sampler that has none', async () => {
    const sampling = { startedAt: 0, windows: aSampler([aWindowsSample(6000)]), vm: aSampler([aReading(1000), aReading(4000)]) }

    await expect(judgedStart(sampling, 5000, state, 300)).rejects.toThrow(`the samplers had nothing from after ${new Date(5000).toISOString()}`)
  })

  it('refuses on a sampler that failed, even with readings from after the look', async () => {
    const vm = { ...aSampler([aReading(1000), aReading(6000)]), failure: () => new Error('the VM sampler died') }

    await expect(judgedStart({ startedAt: 0, windows: aSampler([aWindowsSample(6000)]), vm }, 5000, state, 300)).rejects.toThrow('the VM sampler died')
  })
})
