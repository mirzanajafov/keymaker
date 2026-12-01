'use server'

import { redirect } from 'next/navigation'
import { demoSandboxes } from '../server/demo.ts'
import { SandboxesBusy } from '../server/sandboxes.ts'
import { isPerson } from '../server/seed.ts'
import { sessionToken, startSession } from '../server/session.ts'

async function unlessBusy(work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    if (error instanceof SandboxesBusy) redirect('/?busy')
    throw error
  }
}

export async function openSandbox(): Promise<void> {
  const token = await sessionToken()
  if (token === undefined || (await demoSandboxes().ofSession(token)) === undefined) {
    await unlessBusy(async () => {
      await startSession(await demoSandboxes().open())
    })
  }
  redirect('/')
}

export async function actAs(form: FormData): Promise<void> {
  const token = await sessionToken()
  const person = form.get('person')
  if (token !== undefined && isPerson(person)) await demoSandboxes().actAs(token, person)
  redirect('/')
}

async function sessionAfterReset(token: string | undefined): Promise<string> {
  if (token !== undefined && (await demoSandboxes().reset(token))) return token
  return demoSandboxes().open()
}

export async function resetSandbox(): Promise<void> {
  const token = await sessionToken()
  await unlessBusy(async () => {
    await startSession(await sessionAfterReset(token))
  })
  redirect('/')
}
