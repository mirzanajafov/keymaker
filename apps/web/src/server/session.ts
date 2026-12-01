import { cookies } from 'next/headers'
import { demoSandboxes } from './demo.ts'
import { lifeLimitSeconds, type Sandbox } from './sandboxes.ts'

export const sessionCookie = '__Host-keymaker_session'

export const sessionCookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: lifeLimitSeconds } as const

export async function sessionToken(): Promise<string | undefined> {
  const jar = await cookies()
  return jar.get(sessionCookie)?.value
}

export async function currentSandbox(): Promise<Sandbox | undefined> {
  const token = await sessionToken()
  return token === undefined ? undefined : demoSandboxes().ofSession(token)
}

export async function startSession(token: string): Promise<void> {
  const jar = await cookies()
  jar.set(sessionCookie, token, sessionCookieOptions)
}
