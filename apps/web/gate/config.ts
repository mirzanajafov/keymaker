export interface GateConfig {
  edgeHost: string
  publicPort: number
  nextPort: number
}

const largestPublicPort = 65_534

export function loadGateConfig(env: Readonly<Record<string, string | undefined>>): GateConfig {
  const edgeHost = env.EDGE_PROXY_HOST
  if (edgeHost === undefined || edgeHost === '') throw new Error('EDGE_PROXY_HOST is required: the name of the one proxy whose X-Forwarded-For web believes')
  const publicPort = readPort(env.PORT)
  return { edgeHost, publicPort, nextPort: publicPort + 1 }
}

function readPort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 3161
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < 1 || value > largestPublicPort) {
    throw new Error(`PORT must be an integer between 1 and ${String(largestPublicPort)}, since Next listens on the port after it, got "${raw}"`)
  }
  return value
}
