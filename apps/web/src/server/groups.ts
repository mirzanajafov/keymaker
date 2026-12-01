import type pg from 'pg'
import type { Consistency, Keymaker, TupleUpdate } from './keymaker.ts'
import { idIn, partsOf, type Subject, subjectIn, tupleIn, writtenSubjectOf } from './names.ts'
import { isKnown, isRegistered, namesOf, register } from './objects.ts'
import type { Sandbox } from './sandboxes.ts'
import { noteWrite } from './written.ts'

export interface Group {
  name: string
  members: Subject[]
}

export type GroupChange = 'changed' | 'invalid' | 'unknown' | 'exists'

export type GroupNotice = Exclude<GroupChange, 'changed'> | 'keymaker-unavailable'

type InSandbox = Pick<Sandbox, 'id' | 'writtenAt'>

function memberOf(sandbox: string, tuple: string): Subject {
  const member = writtenSubjectOf(sandbox, partsOf(tuple).subject)
  if (member === undefined) throw new Error(`${tuple} holds a member that is not a person or group of sandbox ${sandbox}`)
  return member
}

export class Groups {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
  ) {}

  async of(sandbox: InSandbox): Promise<Group[]> {
    const asFreshAsItsWrites: Consistency = { mode: 'at_least_as_fresh', zookie: sandbox.writtenAt }
    const names = await namesOf(this.pool, sandbox.id, 'group')
    return Promise.all(
      names.map(async (name) => {
        const { tuples } = await this.keymaker.tuplesOn({ objectType: 'group', objectId: idIn(sandbox.id, name) }, asFreshAsItsWrites)
        return { name, members: tuples.map((tuple) => memberOf(sandbox.id, tuple)) }
      }),
    )
  }

  async create(sandbox: InSandbox, name: string): Promise<GroupChange> {
    return (await register(this.pool, sandbox.id, 'group', name)) ? 'changed' : 'exists'
  }

  async change(sandbox: InSandbox, group: string, op: TupleUpdate['op'], member: Subject): Promise<GroupChange> {
    if (!(await isRegistered(this.pool, sandbox.id, 'group', group))) return 'unknown'
    if (!(await isKnown(this.pool, sandbox.id, member))) return 'invalid'
    const writtenAt = await this.keymaker.write([{ op, tuple: tupleIn(sandbox.id, 'group', group, 'member', subjectIn(sandbox.id, member)) }])
    await noteWrite(this.pool, sandbox.id, writtenAt)
    return 'changed'
  }
}
