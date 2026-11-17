import { type Checker, checkDeadlineMs, maxDepth } from '../check/checker.ts'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import { refuseUnknownMember, typesLeadingTo } from '../schema/members.ts'
import type { Schema } from '../schema/schema.ts'
import type { CheckReads, ObjectRef } from '../store/check-reads.ts'
import type { Revision, SubjectRef } from '../store/tuples.ts'

export interface LookupQuestion {
  resourceType: string
  permission: string
  subject: SubjectRef
}

export interface LookupStats {
  candidatesRefused: number
}

export const maxCandidates = 100_000
const confirmedPerBatch = 100

const keyOf = ({ type, id }: ObjectRef) => `${type}:${id}`

export class Lookup {
  readonly stats: LookupStats = { candidatesRefused: 0 }
  private readonly unchecked: boolean
  private readonly followedSubjects: 'plain' | 'any'

  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    private readonly checker: Checker,
    planted: Planted,
    private readonly deadlineMs = checkDeadlineMs,
  ) {
    this.unchecked = planted.bugs.has('lookup-unchecked')
    this.followedSubjects = planted.bugs.has('lookup-skips-usersets') ? 'plain' : 'any'
  }

  async page({ resourceType, permission, subject }: LookupQuestion, snapshot: Revision, after: string | undefined, limit: number): Promise<string[]> {
    refuseUnknownMember(this.schema, resourceType, permission)
    const deadline = AbortSignal.timeout(this.deadlineMs)
    const candidates = (await this.candidates(resourceType, subject, snapshot, deadline)).filter((id) => after === undefined || id > after).sort()
    const found: string[] = []
    for (let start = 0; start < candidates.length && found.length <= limit; start += confirmedPerBatch) {
      const batch = candidates.slice(start, start + confirmedPerBatch)
      const allowed = this.unchecked ? new Set(batch) : await this.checker.allowedAmong(resourceType, batch, permission, subject, snapshot, deadline)
      this.stats.candidatesRefused += batch.length - allowed.size
      found.push(...batch.filter((id) => allowed.has(id)))
    }
    return found.slice(0, limit + 1)
  }

  private async candidates(resourceType: string, subject: SubjectRef, snapshot: Revision, deadline: AbortSignal): Promise<string[]> {
    const types = [...typesLeadingTo(this.schema, resourceType)]
    const start = { type: subject.type, id: subject.id }
    const reached = new Map([[keyOf(start), start]])
    let frontier: ObjectRef[] = [start]
    for (let round = 1; frontier.length > 0; round += 1) {
      if (deadline.aborted) throw new KeymakerError('deadline_exceeded', `the lookup ran past its ${String(this.deadlineMs)} ms deadline`)
      const room = maxCandidates - reached.size + 1
      const named = await this.reads.objectsNaming(frontier, snapshot, { subjects: this.followedSubjects, types, limit: room })
      if (named.length >= room) {
        throw new KeymakerError('too_many_candidates', `the lookup's reverse walk reached more than ${String(maxCandidates)} objects`)
      }
      frontier = named.filter((object) => !reached.has(keyOf(object)))
      if (frontier.length > 0 && round > maxDepth) {
        throw new KeymakerError('depth_exceeded', `the lookup's reverse walk went deeper than ${String(maxDepth)} steps`)
      }
      for (const object of frontier) reached.set(keyOf(object), object)
    }
    return [...reached.values()].filter(({ type }) => type === resourceType).map(({ id }) => id)
  }
}
