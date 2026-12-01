'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { visitorHeader } from '../../gate/visitor-header.ts'
import { demoDocuments, demoSandboxes } from '../server/demo.ts'
import { type Handed, type Notice, SandboxDesk } from '../server/desk.ts'
import { documentNameOf, type Saved, type SaveNotice, type SaveRefusal, versionBodyOf } from '../server/documents.ts'
import { KeymakerUnavailable } from '../server/keymaker.ts'
import { OpenLimit } from '../server/open-limit.ts'
import { isPerson } from '../server/seed.ts'
import { currentSandbox, sessionToken, startSession } from '../server/session.ts'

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
  revalidatePath('/', 'layout')
}

export async function resetSandbox(): Promise<Notice> {
  return sessionOrNotice(await desk().reset(await visitorAddress(), await sessionToken()))
}

export async function saveVersion(_refusal: SaveRefusal | undefined, form: FormData): Promise<SaveRefusal | undefined> {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const submitted = form.get('body')
  const refuse = (notice: SaveNotice): SaveRefusal => ({ notice, body: typeof submitted === 'string' ? submitted : '' })
  const name = documentNameOf(form.get('document'))
  const body = versionBodyOf(submitted)
  if (name === undefined || body === undefined) return refuse('invalid')
  let saved: Saved
  try {
    saved = await demoDocuments().save(sandbox, name, body)
  } catch (error) {
    if (error instanceof KeymakerUnavailable) return refuse('keymaker-unavailable')
    throw error
  }
  if (saved !== 'saved') return refuse(saved)
  revalidatePath(`/documents/${name}`)
  return undefined
}
