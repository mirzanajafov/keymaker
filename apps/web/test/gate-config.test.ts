import { describe, expect, it } from 'vitest'
import { loadGateConfig } from '../gate/config.ts'

const env = { EDGE_PROXY_HOST: 'edge-caddy' }

describe("the gate's configuration", () => {
  it('listens on 3161 with Next on 3162 unless told otherwise, and counts an empty PORT as unset', () => {
    expect(loadGateConfig(env)).toEqual({ edgeHost: 'edge-caddy', publicPort: 3161, nextPort: 3162 })
    expect(loadGateConfig({ ...env, PORT: '' })).toMatchObject({ publicPort: 3161, nextPort: 3162 })
    expect(loadGateConfig({ ...env, PORT: '8080' })).toMatchObject({ publicPort: 8080, nextPort: 8081 })
  })

  it.each(['0', '65535', '80.5', 'http', '-1', '1e3', ' 3161 '])('rejects the port "%s", naming it', (raw) => {
    expect(() => loadGateConfig({ ...env, PORT: raw })).toThrow(
      `PORT must be an integer between 1 and 65534, since Next listens on the port after it, got "${raw}"`,
    )
  })

  it.each([{}, { EDGE_PROXY_HOST: '' }])('requires EDGE_PROXY_HOST', (unset) => {
    expect(() => loadGateConfig(unset)).toThrow('EDGE_PROXY_HOST is required')
  })
})
