import { describe, expect, it, onTestFinished, vi } from 'vitest'

describe("the demo's sandboxes", () => {
  it('share one pool when Next bundles their module twice, for instrumentation and for the pages, while each copy keeps its own classes', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://keymaker:keymaker@127.0.0.1:1/nowhere')
    vi.stubEnv('KEYMAKER_URL', 'http://127.0.0.1:1')
    vi.stubEnv('KEYMAKER_SERVICE_TOKEN', 'a-service-token-only-these-tests-use')
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      await globalThis.keymakerDemoPool?.end()
      globalThis.keymakerDemoPool = undefined
    })
    const forInstrumentation = await import('../src/server/demo.ts')
    forInstrumentation.demoSandboxes()
    const pool = globalThis.keymakerDemoPool
    vi.resetModules()
    const forPages = await import('../src/server/demo.ts')
    const { Sandboxes } = await import('../src/server/sandboxes.ts')

    expect(forPages.demoSandboxes()).toBeInstanceOf(Sandboxes)
    expect(forPages.demoSandboxes()).not.toBe(forInstrumentation.demoSandboxes())
    expect(pool).toBeDefined()
    expect(globalThis.keymakerDemoPool).toBe(pool)
  })
})
