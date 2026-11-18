import { setTimeout as sleep } from 'node:timers/promises'
import { compose } from './docker.ts'
import { withCleanup } from './lab.ts'
import { quietOfRun, shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'

await withCleanup(
  () =>
    withSampling(async (sampling) => {
      const session = await waitUntilQuiet(sampling)
      const startedAt = Date.now()
      await sleep(shortestRunSeconds * 1000)
      const quiet = await quietOfRun(sampling, { startedAt, endedAt: Date.now() })
      console.info(JSON.stringify({ session, quiet }, null, 2))
    }),
  async () => {
    await compose(['down'])
  },
)
