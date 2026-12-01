import type { Sandboxes } from './sandboxes.ts'

const sweepEveryMs = 5 * 60_000

async function sweepAndLog(sandboxes: Sandboxes): Promise<void> {
  try {
    for (const failure of await sandboxes.sweep()) console.error(failure.message)
  } catch (error) {
    console.error(`a sandbox sweep failed, and the next one tries again: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function sweepForever(sandboxes: Sandboxes): void {
  const sweepThenWait = (): void => {
    void sweepAndLog(sandboxes).finally(() => setTimeout(sweepThenWait, sweepEveryMs).unref())
  }
  sweepThenWait()
}
