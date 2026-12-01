import { cookies } from 'next/headers'
import { demoSandboxes } from './demo.ts'
import { hashOf, lifeLimitSeconds, type Sandbox } from './sandboxes.ts'

export const sessionCookie = '__Host-keymaker_session'

export const sessionCookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: lifeLimitSeconds } as const

export async function sessionToken(): Promise<string | undefined> {
  const jar = await cookies()
  return jar.get(sessionCookie)?.value
}

export interface Session {
  sandbox: Sandbox
  key: string
}

export async function currentSession(): Promise<Session | undefined> {
  const token = await sessionToken()
  const sandbox = token === undefined ? undefined : await demoSandboxes().ofSession(token)
  return token === undefined || sandbox === undefined ? undefined : { sandbox, key: hashOf(token).toString('hex') }
}

export async function currentSandbox(): Promise<Sandbox | undefined> {
  return (await currentSession())?.sandbox
}

export async function startSession(token: string): Promise<void> {
  const jar = await cookies()
  jar.set(sessionCookie, token, sessionCookieOptions)
}
