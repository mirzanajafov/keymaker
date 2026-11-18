import { setTimeout as sleep } from 'node:timers/promises'
import { compose } from './docker.ts'
import { refuseToShareTheLaptop, withCleanup } from './lab.ts'
import { quietOfRun, shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'

await refuseToShareTheLaptop()
await withCleanup(
  () =>
    withSampling(async (sampling) => {
      const session = await waitUntilQuiet(sampling)
      const startedAt = Date.now()
      await sleep(shortestRunSeconds * 1000)
      const quiet = await quietOfRun(sampling, { startedAt, endedAt: Date.now() })
      const arrivals = sampling.windows.samples.map(({ at, receivedAt }) => receivedAt - at)
      const shown = { ...quiet, othersCoresMean: Math.max(0, quiet.othersCoresMean), othersCoresMax: Math.max(0, quiet.othersCoresMax) }
      console.info(JSON.stringify({ session, quiet: shown, typeperfLateMs: { least: Math.min(...arrivals), most: Math.max(...arrivals) } }, null, 2))
    }),
  async () => {
    await compose(['down'])
  },
)
