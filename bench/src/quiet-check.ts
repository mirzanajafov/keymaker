import { compose } from './docker.ts'
import { refuseToShareTheLaptop, withCleanup } from './lab.ts'
import { rawPath } from './paths.ts'
import { idleWindow, waitUntilQuiet, withSampling } from './sampling.ts'

const rawDir = `quiet/${new Date().toISOString().replaceAll(':', '-')}`

await refuseToShareTheLaptop()
await withCleanup(
  () =>
    withSampling(async (sampling) => {
      const session = await waitUntilQuiet(sampling, `${rawPath(rawDir)}start.json`)
      const quiet = await idleWindow(sampling)
      const arrivals = sampling.windows.samples.map(({ at, receivedAt }) => receivedAt - at)
      const shown = { ...quiet, othersCoresMean: Math.max(0, quiet.othersCoresMean), othersCoresMax: Math.max(0, quiet.othersCoresMax) }
      console.info(JSON.stringify({ session, quiet: shown, typeperfLateMs: { least: Math.min(...arrivals), most: Math.max(...arrivals) } }, null, 2))
    }),
  async () => {
    await compose(['down'])
  },
)
