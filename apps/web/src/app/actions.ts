'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { visitorHeader } from '../../gate/visitor-header.ts'
import { demoDocuments, demoGroups, demoRace, demoSandboxes, demoSharing } from '../server/demo.ts'
import { versionBodyOf } from '../server/documents.ts'
import { grantChangeOf, memberChangeOf, moveOf } from '../server/forms.ts'
import { KeymakerUnavailable } from '../server/keymaker.ts'
import { opens, plays, writes } from '../server/limits.ts'
import { nameOf } from '../server/names.ts'
import { isPerson } from '../server/people.ts'
import type { Sandbox } from '../server/sandboxes.ts'
import { currentSandbox, currentSession, sessionToken, startSession } from '../server/session.ts'
import { type Handed, SandboxDesk } from './desk.ts'
import type { GroupNotice, GroupRefusal, SandboxNotice, SaveNotice, SaveRefusal, SharingNotice, WriteRefusal } from './notices.ts'
import type { RaceState } from './race-player.tsx'

const desk = (): SandboxDesk => new SandboxDesk(demoSandboxes(), opens)

async function visitorAddress(): Promise<string> {
  return (await headers()).get(visitorHeader) ?? 'local'
}

async function sandboxForWrite(): Promise<Sandbox | WriteRefusal> {
  const session = await currentSession()
  if (session === undefined) redirect('/')
  const refused = writes.take(session.key, await visitorAddress())
  if (refused === undefined) return session.sandbox
  return refused === 'session' ? 'too-many-writes' : 'too-many-writes-here'
}

async function reachingKeymaker<T>(change: () => Promise<T>): Promise<T | 'keymaker-unavailable'> {
  try {
    return await change()
  } catch (error) {
    if (error instanceof KeymakerUnavailable) return 'keymaker-unavailable'
    throw error
  }
}

function refusalOrRevalidate<Refusal extends string>(outcome: Refusal | 'changed', path: string): Refusal | undefined {
  if (outcome !== 'changed') return outcome
  revalidatePath(path)
  return undefined
}

async function sessionOrNotice(handed: Handed): Promise<SandboxNotice> {
  if ('notice' in handed) return handed.notice
  await startSession(handed.token)
  redirect('/')
}

export async function openSandbox(): Promise<SandboxNotice> {
  if ((await currentSandbox()) !== undefined) redirect('/')
  return sessionOrNotice(await desk().open(await visitorAddress()))
}

export async function actAs(form: FormData): Promise<void> {
  const token = await sessionToken()
  const person = form.get('person')
  if (token !== undefined && isPerson(person)) await demoSandboxes().actAs(token, person)
  revalidatePath('/', 'layout')
}

export async function resetSandbox(): Promise<SandboxNotice> {
  return sessionOrNotice(await desk().reset(await visitorAddress(), await sessionToken()))
}

export async function saveVersion(_refusal: SaveRefusal | undefined, form: FormData): Promise<SaveRefusal | undefined> {
  const sandbox = await sandboxForWrite()
  const submitted = form.get('body')
  const refuse = (notice: SaveNotice): SaveRefusal => ({ notice, body: typeof submitted === 'string' ? submitted : '' })
  if (typeof sandbox === 'string') return refuse(sandbox)
  const name = nameOf(form.get('document'))
  const body = versionBodyOf(submitted)
  if (name === undefined || body === undefined) return refuse('invalid')
  const saved = await reachingKeymaker(() => demoDocuments().save(sandbox, name, body))
  if (saved !== 'saved') return refuse(saved)
  revalidatePath(`/documents/${name}`)
  return undefined
}

export async function changeSharing(_notice: SharingNotice | undefined, form: FormData): Promise<SharingNotice | undefined> {
  const sandbox = await sandboxForWrite()
  if (typeof sandbox === 'string') return sandbox
  const change = grantChangeOf(form)
  if (change === undefined) return 'invalid'
  const { document: name, op, grant } = change
  return refusalOrRevalidate(await reachingKeymaker(() => demoSharing().change(sandbox, name, op, grant)), `/documents/${name}/sharing`)
}

export async function moveDocument(_notice: SharingNotice | undefined, form: FormData): Promise<SharingNotice | undefined> {
  const sandbox = await sandboxForWrite()
  if (typeof sandbox === 'string') return sandbox
  const move = moveOf(form)
  if (move === undefined) return 'invalid'
  const { document: name, folder } = move
  return refusalOrRevalidate(await reachingKeymaker(() => demoSharing().move(sandbox, name, folder)), `/documents/${name}/sharing`)
}

export async function createGroup(_refusal: GroupRefusal | undefined, form: FormData): Promise<GroupRefusal | undefined> {
  const sandbox = await sandboxForWrite()
  const submitted = form.get('name')
  const refuse = (notice: GroupNotice): GroupRefusal => ({ notice, name: typeof submitted === 'string' ? submitted : '' })
  if (typeof sandbox === 'string') return refuse(sandbox)
  const name = nameOf(submitted)
  if (name === undefined) return refuse('invalid')
  const created = await demoGroups().create(sandbox, name)
  if (created !== 'changed') return refuse(created)
  revalidatePath('/groups')
  return undefined
}

export async function changeMembers(_notice: GroupNotice | undefined, form: FormData): Promise<GroupNotice | undefined> {
  const sandbox = await sandboxForWrite()
  if (typeof sandbox === 'string') return sandbox
  const change = memberChangeOf(form)
  if (change === undefined) return 'invalid'
  const { group, op, member } = change
  return refusalOrRevalidate(await reachingKeymaker(() => demoGroups().change(sandbox, group, op, member)), '/groups')
}

export async function playRace(): Promise<RaceState> {
  const session = await currentSession()
  if (session === undefined) redirect('/')
  const refused = plays.take(session.key, await visitorAddress())
  if (refused !== undefined) return { notice: refused === 'session' ? 'too-many-plays' : 'too-many-plays-here' }
  const outcome = await reachingKeymaker(() => demoRace().play(session.sandbox))
  return typeof outcome === 'string' ? { notice: outcome } : { played: outcome }
}
