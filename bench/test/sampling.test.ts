import { describe, expect, it } from 'vitest'
import type { Sampler } from '../src/sampler.ts'
import type { SessionVerdict } from '../src/quiet.ts'
import { sampledPast, type StartLook, waitForQuiet } from '../src/sampling.ts'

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

  function aStart(verdicts: (at: number) => SessionVerdict) {
    let time = 0
    const recorded: (readonly StartLook[])[] = []
    const looksSince: number[] = []
    const start = waitForQuiet({
      now: () => time,
      pause: (ms) => {
        time += ms
        return Promise.resolve()
      },
      look: (since) => {
        looksSince.push(since)
        return Promise.resolve({ verdict: verdicts(since), windows })
      },
      record: (looks) => {
        recorded.push([...looks])
        return Promise.resolve()
      },
    })
    return { start, recorded, looksSince }
  }

  it('waits out noise that passes, looking every 10 s, and records each look and how long it waited', async () => {
    const { start, recorded, looksSince } = aStart((at) => (at < 20_000 ? busy : quiet))

    await expect(start).resolves.toMatchObject({ waitedMs: 20_000, looks: [{ noise: busy.noise }, { noise: busy.noise }, { noise: [] }] })
    expect(looksSince).toEqual([0, 10_000, 20_000])
    expect(recorded.map((looks) => looks.length)).toEqual([1, 2, 3])
  })

  it('refuses noise that is still there after 3 minutes, naming it, with every look already recorded', async () => {
    const { start, recorded } = aStart(() => busy)

    await expect(start).rejects.toThrow(
      'the laptop stayed too busy for a session for 180 s:\n- these Windows processes use more than 1% of the machine: chrome at 1.3%',
    )
    expect(recorded.at(-1)).toHaveLength(19)
  })

  it('refuses a laptop that is not set up at once, after recording the look', async () => {
    const { start, recorded } = aStart(() => ({ ...busy, setup: ['the laptop is on battery'] }))

    await expect(start).rejects.toThrow('the laptop is not set up for a session:\n- the laptop is on battery')
    expect(recorded).toHaveLength(1)
  })

  it('looks again a minute later while Windows maintenance runs, and gives up after 30 minutes', async () => {
    const maintenance = { ...quiet, wait: ['Windows maintenance is running: msmpeng at 2.0%'] }
    const { start, looksSince } = aStart(() => maintenance)

    await expect(start).rejects.toThrow('still waiting after 30 minutes: Windows maintenance is running: msmpeng at 2.0%')
    expect(looksSince.slice(0, 3)).toEqual([0, 60_000, 120_000])
  })
})
