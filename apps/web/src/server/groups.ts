import type pg from 'pg'
import type { Consistency, Keymaker, ObjectFilter, TupleUpdate } from './keymaker.ts'
import { idIn, partsOf, shown, type Subject, subjectIn, tupleIn, writtenSubjectOf } from './names.ts'
import { byName, isKnown, isRegistered, namesOf, register } from './objects.ts'
import type { Sandbox } from './sandboxes.ts'
import { mostGroups, mostNestings } from './caps.ts'
import { inTransaction } from './transaction.ts'
import { noteWrite } from './written.ts'

export interface Group {
  name: string
  members: Subject[]
}

export type GroupChange = 'changed' | 'invalid' | 'unknown' | 'exists' | 'groups-full' | 'nesting-full' | 'busy'

type InSandbox = Pick<Sandbox, 'id' | 'writtenAt'>

const groupObject = (sandbox: string, name: string): ObjectFilter => ({ objectType: 'group', objectId: idIn(sandbox, name) })

function holdingGroupCaps<T>(pool: pg.Pool, sandbox: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T | 'busy'> {
  return inTransaction(pool, async (client): Promise<T | 'busy'> => {
    const { rows } = await client.query<{ taken: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('demo.caps:' || $1)) AS taken", [sandbox])
    return rows[0]?.taken === true ? work(client) : 'busy'
  })
}

const byMember = (one: Subject, other: Subject): number => byName(shown(one), shown(other))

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
    const names = await namesOf(this.pool, sandbox.id, 'group')
    const [first] = names
    if (first === undefined) return []
    const pinned = await this.keymaker.tuplesOn(groupObject(sandbox.id, first), { mode: 'at_least_as_fresh', zookie: sandbox.writtenAt })
    const atTheFirstRead: Consistency = { mode: 'at_exact_snapshot', zookie: pinned.readAt }
    return Promise.all(
      names.map(async (name) => {
        const { tuples } = name === first ? pinned : await this.keymaker.tuplesOn(groupObject(sandbox.id, name), atTheFirstRead)
        return { name, members: tuples.map((tuple) => memberOf(sandbox.id, tuple)).sort(byMember) }
      }),
    )
  }

  create(sandbox: InSandbox, name: string): Promise<GroupChange> {
    return holdingGroupCaps(this.pool, sandbox.id, async (client): Promise<GroupChange> => {
      if ((await namesOf(client, sandbox.id, 'group')).length >= mostGroups) return 'groups-full'
      return (await register(client, sandbox.id, 'group', name)) ? 'changed' : 'exists'
    })
  }

  async change(sandbox: InSandbox, group: string, op: TupleUpdate['op'], member: Subject): Promise<GroupChange> {
    if (!(await isRegistered(this.pool, sandbox.id, 'group', group))) return 'unknown'
    if (!(await isKnown(this.pool, sandbox.id, member))) return 'invalid'
    const update: TupleUpdate = { op, tuple: tupleIn(sandbox.id, 'group', group, 'member', subjectIn(sandbox.id, member)) }
    const nests = op === 'touch' && member.type === 'group'
    const written = nests ? await holdingGroupCaps(this.pool, sandbox.id, (client) => this.nest(client, sandbox.id, update)) : await this.write(update)
    if (typeof written === 'string') return written
    await noteWrite(this.pool, sandbox.id, written.writtenAt)
    return 'changed'
  }

  private async nest(client: pg.PoolClient, sandbox: string, update: TupleUpdate): Promise<{ writtenAt: string } | 'nesting-full'> {
    const groups = await namesOf(client, sandbox, 'group')
    const reads = await Promise.all(groups.map((name) => this.keymaker.tuplesOn(groupObject(sandbox, name))))
    const nestings = reads.flatMap(({ tuples }) => tuples).filter((tuple) => writtenSubjectOf(sandbox, partsOf(tuple).subject)?.type === 'group')
    if (!nestings.includes(update.tuple) && nestings.length >= mostNestings) return 'nesting-full'
    return this.write(update)
  }

  private async write(update: TupleUpdate): Promise<{ writtenAt: string }> {
    return { writtenAt: await this.keymaker.write([update]) }
  }
}
