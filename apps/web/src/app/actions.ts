'use server'

import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { visitorHeader } from '../../gate/visitor-header.ts'
import { demoSandboxes } from '../server/demo.ts'
import { type Handed, type Notice, SandboxDesk } from '../server/desk.ts'
import { OpenLimit } from '../server/open-limit.ts'
import { isPerson } from '../server/seed.ts'
import { sessionToken, startSession } from '../server/session.ts'

const openLimit = new OpenLimit()

const desk = (): SandboxDesk => new SandboxDesk(demoSandboxes(), openLimit)

async function visitorAddress(): Promise<string> {
  return (await headers()).get(visitorHeader) ?? 'local'
}

async function sessionOrNotice(handed: Handed): Promise<Notice> {
  if ('notice' in handed) return handed.notice
  await startSession(handed.token)
  redirect('/')
}

export async function openSandbox(): Promise<Notice> {
  const token = await sessionToken()
  if (token !== undefined && (await demoSandboxes().ofSession(token)) !== undefined) redirect('/')
  return sessionOrNotice(await desk().open(await visitorAddress()))
}

export async function actAs(form: FormData): Promise<void> {
  const token = await sessionToken()
  const person = form.get('person')
  if (token !== undefined && isPerson(person)) await demoSandboxes().actAs(token, person)
  redirect('/')
}

export async function resetSandbox(): Promise<Notice> {
  return sessionOrNotice(await desk().reset(await visitorAddress(), await sessionToken()))
}
