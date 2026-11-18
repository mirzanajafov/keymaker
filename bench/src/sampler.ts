import type { ChildProcessByStdio } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'

export interface Sampler<T> {
  readonly samples: readonly T[]
  failure(): Error | undefined
  stop(): Promise<void>
}

export function lineSampler<T>(
  name: string,
  child: ChildProcessByStdio<null, Readable, null>,
  parse: (line: string, at: number) => T | undefined,
  stop: () => Promise<void>,
): Sampler<T> {
  const samples: T[] = []
  let failure: Error | undefined
  let stopping = false
  const exited = once(child, 'close').then(
    () => undefined,
    () => undefined,
  )
  child.on('error', (error) => {
    if (!stopping) failure = new Error(`the ${name} sampler failed to start`, { cause: error })
  })
  child.on('exit', (code, signal) => {
    if (!stopping) failure ??= new Error(`the ${name} sampler exited with ${String(code ?? signal)}`)
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const sample = parse(line, Date.now())
      if (sample !== undefined) samples.push(sample)
    } catch (error) {
      failure ??= new Error(`the ${name} sampler printed a line it can't read`, { cause: error })
    }
  })
  return {
    samples,
    failure: () => failure,
    stop: async () => {
      stopping = true
      await stop()
      await exited
    },
  }
}
