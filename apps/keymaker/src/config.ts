export interface Config {
  port: number
  databaseUrl: string
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    port: readPort(env, 'PORT', 3160),
    databaseUrl: readRequired(env, 'DATABASE_URL'),
  }
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const port = Number(raw)
  if (!/^\d+$/.test(raw) || port < 1 || port > 65_535) throw new Error(`${name} must be an integer between 1 and 65535, got "${raw}"`)
  return port
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}
