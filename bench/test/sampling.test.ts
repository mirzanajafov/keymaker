import { describe, expect, it } from 'vitest'
import type { Sampler } from '../src/sampler.ts'
import { sampledPast } from '../src/sampling.ts'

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
