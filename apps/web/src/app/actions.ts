'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { visitorHeader } from '../../gate/visitor-header.ts'
import { demoDocuments, demoGroups, demoSandboxes, demoSharing } from '../server/demo.ts'
import { type Handed, type Notice, SandboxDesk } from '../server/desk.ts'
import { type SaveNotice, type SaveRefusal, versionBodyOf } from '../server/documents.ts'
import type { GroupNotice } from '../server/groups.ts'
import { KeymakerUnavailable, type TupleUpdate } from '../server/keymaker.ts'
import { nameOf, subjectOf } from '../server/names.ts'
import { OpenLimit } from '../server/open-limit.ts'
import { isPerson } from '../server/people.ts'
import { currentSandbox, sessionToken, startSession } from '../server/session.ts'
import { isSharedRelation, type SharingNotice } from '../server/sharing.ts'

const openLimit = new OpenLimit()

const desk = (): SandboxDesk => new SandboxDesk(demoSandboxes(), openLimit)

async function visitorAddress(): Promise<string> {
  return (await headers()).get(visitorHeader) ?? 'local'
}

async function reachingKeymaker<T>(change: () => Promise<T>): Promise<T | 'keymaker-unavailable'> {
  try {
    return await change()
  } catch (error) {
    if (error instanceof KeymakerUnavailable) return 'keymaker-unavailable'
    throw error
  }
}

function noticeOf<Refusal extends string>(outcome: Refusal | 'changed', path: string): Refusal | undefined {
  if (outcome !== 'changed') return outcome
  revalidatePath(path)
  return undefined
}

const opOf = (value: unknown): TupleUpdate['op'] | undefined => (value === 'touch' || value === 'delete' ? value : undefined)

async function sessionOrNotice(handed: Handed): Promise<Notice> {
  if ('notice' in handed) return handed.notice
  await startSession(handed.token)
  redirect('/')
}

export async function openSandbox(): Promise<Notice> {
  if ((await currentSandbox()) !== undefined) redirect('/')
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
  const name = nameOf(form.get('document'))
  const body = versionBodyOf(submitted)
  if (name === undefined || body === undefined) return refuse('invalid')
  const saved = await reachingKeymaker(() => demoDocuments().save(sandbox, name, body))
  if (saved !== 'saved') return refuse(saved)
  revalidatePath(`/documents/${name}`)
  return undefined
}

export async function changeSharing(_notice: SharingNotice | undefined, form: FormData): Promise<SharingNotice | undefined> {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = nameOf(form.get('document'))
  const op = opOf(form.get('op'))
  const relation = form.get('relation')
  const subject = subjectOf(form.get('subject'))
  if (name === undefined || op === undefined || !isSharedRelation(relation) || subject === undefined) return 'invalid'
  return noticeOf(await reachingKeymaker(() => demoSharing().change(sandbox, name, op, { relation, subject })), `/documents/${name}/sharing`)
}

export async function moveDocument(_notice: SharingNotice | undefined, form: FormData): Promise<SharingNotice | undefined> {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = nameOf(form.get('document'))
  const chosen = form.get('folder')
  const folder = chosen === '' ? null : nameOf(chosen)
  if (name === undefined || folder === undefined) return 'invalid'
  return noticeOf(await reachingKeymaker(() => demoSharing().move(sandbox, name, folder)), `/documents/${name}/sharing`)
}

export async function createGroup(_notice: GroupNotice | undefined, form: FormData): Promise<GroupNotice | undefined> {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const name = nameOf(form.get('name'))
  if (name === undefined) return 'invalid'
  return noticeOf(await demoGroups().create(sandbox, name), '/groups')
}

export async function changeMembers(_notice: GroupNotice | undefined, form: FormData): Promise<GroupNotice | undefined> {
  const sandbox = await currentSandbox()
  if (sandbox === undefined) redirect('/')
  const group = nameOf(form.get('group'))
  const op = opOf(form.get('op'))
  const member = subjectOf(form.get('member'))
  if (group === undefined || op === undefined || member === undefined) return 'invalid'
  return noticeOf(await reachingKeymaker(() => demoGroups().change(sandbox, group, op, member)), '/groups')
}
