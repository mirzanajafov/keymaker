import { describe, expect, it } from 'vitest'
import { SandboxDesk } from '../src/server/desk.ts'
import { KeymakerUnavailable } from '../src/server/keymaker.ts'
import { openRate } from '../src/server/limits.ts'
import { RateLimit } from '../src/server/rate-limit.ts'
import { HandOverFailed, type Sandboxes, SandboxesBusy } from '../src/server/sandboxes.ts'

const visitor = '203.0.113.9'

const afterAdding = (cause: Error): HandOverFailed => new HandOverFailed(`sandbox k7f2q9 was added, but handing it over failed: ${cause.message}`, { cause })

function aDesk(sandboxes: Partial<Pick<Sandboxes, 'open' | 'reset'>> = {}): SandboxDesk {
  return new SandboxDesk({ open: () => Promise.resolve('opened'), reset: () => Promise.resolve(true), ...sandboxes }, new RateLimit(openRate, () => 0))
}

describe('the desk that hands visitors their sandboxes', () => {
  it('charges every reset against the hour, like an open', async () => {
    const desk = aDesk()
    for (let reset = 0; reset < 10; reset += 1) expect(await desk.reset(visitor, 'kept')).toEqual({ token: 'kept' })

    expect(await desk.reset(visitor, 'kept')).toEqual({ notice: 'too-many-opens' })
    expect(await desk.open(visitor)).toEqual({ notice: 'too-many-opens' })
  })

  it('opens a sandbox under the same charge when a reset comes without a session the server knows', async () => {
    const desk = aDesk({ reset: () => Promise.resolve(false) })

    expect(await desk.reset(visitor, 'unknown')).toEqual({ token: 'opened' })
    expect(await desk.reset(visitor, undefined)).toEqual({ token: 'opened' })
    for (let open = 0; open < 8; open += 1) expect(await desk.open(visitor)).toEqual({ token: 'opened' })
    expect(await desk.open(visitor)).toEqual({ notice: 'too-many-opens' })
  })

  it('names the refusal when the demo is busy or keymaker is unavailable', async () => {
    const busy = aDesk({ open: () => Promise.reject(new SandboxesBusy('the demo is full')) })
    const busyRepointing = aDesk({ reset: () => Promise.reject(afterAdding(new SandboxesBusy('a lock the sandboxes need stayed taken'))) })
    const unavailable = aDesk({ reset: () => Promise.reject(afterAdding(new KeymakerUnavailable('keymaker could not be reached for /v1/write'))) })

    expect(await busy.open(visitor)).toEqual({ notice: 'busy' })
    expect(await busyRepointing.reset(visitor, 'kept')).toEqual({ notice: 'busy' })
    expect(await unavailable.reset(visitor, 'kept')).toEqual({ notice: 'keymaker-unavailable' })
  })

  it('gives the charge back when no sandbox was added, so ten busy answers lock nobody out', async () => {
    let busy = true
    const desk = aDesk({ open: () => (busy ? Promise.reject(new SandboxesBusy('the demo is full')) : Promise.resolve('opened')) })
    for (let open = 0; open < 10; open += 1) expect(await desk.open(visitor)).toEqual({ notice: 'busy' })

    busy = false

    expect(await desk.open(visitor)).toEqual({ token: 'opened' })
  })

  it('keeps the charge once a sandbox was added, so ten opens that fail on keymaker count against the hour', async () => {
    const desk = aDesk({ open: () => Promise.reject(afterAdding(new KeymakerUnavailable('keymaker did not answer /v1/write within 10000 ms'))) })
    for (let open = 0; open < 10; open += 1) expect(await desk.open(visitor)).toEqual({ notice: 'keymaker-unavailable' })

    expect(await desk.open(visitor)).toEqual({ notice: 'too-many-opens' })
  })

  it('rethrows a failure after the sandbox was added and keeps its charge', async () => {
    const desk = aDesk({ open: () => Promise.reject(afterAdding(new Error('a bug'))) })
    for (let open = 0; open < 10; open += 1) await expect(desk.open(visitor)).rejects.toBeInstanceOf(HandOverFailed)

    expect(await desk.open(visitor)).toEqual({ notice: 'too-many-opens' })
  })

  it('rethrows any other failure, after giving its charge back', async () => {
    let failing = true
    const desk = aDesk({ open: () => (failing ? Promise.reject(new Error('a bug')) : Promise.resolve('opened')) })
    for (let open = 0; open < 10; open += 1) await expect(desk.open(visitor)).rejects.toThrow('a bug')

    failing = false

    expect(await desk.open(visitor)).toEqual({ token: 'opened' })
  })
})
