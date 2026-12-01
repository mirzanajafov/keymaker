import { describe, expect, it, onTestFinished, vi } from 'vitest'

describe("the demo's shared sandboxes", () => {
  it('are one instance with one pool even when Next bundles their module twice, for instrumentation and for the pages', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://keymaker:keymaker@127.0.0.1:1/nowhere')
    vi.stubEnv('KEYMAKER_URL', 'http://127.0.0.1:1')
    vi.stubEnv('KEYMAKER_SERVICE_TOKEN', 'a-service-token-only-these-tests-use')
    onTestFinished(() => {
      vi.unstubAllEnvs()
      globalThis.keymakerDemoSandboxes = undefined
    })
    const forInstrumentation = await import('../src/server/demo.ts')
    vi.resetModules()
    const forPages = await import('../src/server/demo.ts')

    expect(forPages).not.toBe(forInstrumentation)
    expect(forPages.demoSandboxes()).toBe(forInstrumentation.demoSandboxes())
  })
})
