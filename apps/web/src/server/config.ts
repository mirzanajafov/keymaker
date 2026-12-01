export interface WebConfig {
  databaseUrl: string
  keymakerUrl: string
  serviceToken: string
}

const shortestServiceToken = 32

export function loadWebConfig(env: Readonly<Record<string, string | undefined>>): WebConfig {
  const serviceToken = readRequired(env, 'KEYMAKER_SERVICE_TOKEN')
  if (serviceToken.length < shortestServiceToken) throw new Error(`KEYMAKER_SERVICE_TOKEN must be at least ${String(shortestServiceToken)} characters`)
  const keymakerUrl = readRequired(env, 'KEYMAKER_URL')
  const protocol = URL.parse(keymakerUrl)?.protocol
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error(`KEYMAKER_URL must be an http or https URL, got "${keymakerUrl}"`)
  return { databaseUrl: readRequired(env, 'DATABASE_URL'), keymakerUrl: keymakerUrl.replace(/\/+$/, ''), serviceToken }
}

function readRequired(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}
