'use server'

import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { visitorHeader } from '../../gate/visitor-header.ts'
import { demoSandboxes } from '../server/demo.ts'
import { OpenLimit, TooManyOpens } from '../server/open-limit.ts'
import { SandboxesBusy } from '../server/sandboxes.ts'
import { isPerson } from '../server/seed.ts'
import { sessionToken, startSession } from '../server/session.ts'

const openLimit = new OpenLimit()

async function openForVisitor(): Promise<string> {
  openLimit.take((await headers()).get(visitorHeader) ?? 'local')
  return demoSandboxes().open()
}

async function busyOrHome(work: () => Promise<void>): Promise<boolean> {
  try {
    await work()
  } catch (error) {
    if (error instanceof SandboxesBusy || error instanceof TooManyOpens) return true
    throw error
  }
  redirect('/')
}

export async function openSandbox(): Promise<boolean> {
  const token = await sessionToken()
  if (token !== undefined && (await demoSandboxes().ofSession(token)) !== undefined) redirect('/')
  return busyOrHome(async () => {
    await startSession(await openForVisitor())
  })
}

export async function actAs(form: FormData): Promise<void> {
  const token = await sessionToken()
  const person = form.get('person')
  if (token !== undefined && isPerson(person)) await demoSandboxes().actAs(token, person)
  redirect('/')
}

async function sessionAfterReset(token: string | undefined): Promise<string> {
  if (token !== undefined && (await demoSandboxes().reset(token))) return token
  return openForVisitor()
}

export async function resetSandbox(): Promise<boolean> {
  const token = await sessionToken()
  return busyOrHome(async () => {
    await startSession(await sessionAfterReset(token))
  })
}
