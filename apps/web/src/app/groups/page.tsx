import { redirect } from 'next/navigation'
import { demoGroups } from '../../server/demo.ts'
import { pageLoads } from '../../server/limits.ts'
import { shown, type Subject } from '../../server/names.ts'
import { personNames } from '../../server/people.ts'
import { currentSession } from '../../server/session.ts'
import { ActionForm } from '../action-form.tsx'
import { changeMembers, createGroup } from '../actions.ts'
import { Bar } from '../bar.tsx'
import { type GroupNotice, keymakerUnavailable, writeNotices } from '../notices.ts'
import { SubjectOptions } from '../subject-options.tsx'
import { TooManyPageLoads } from '../too-many-page-loads.tsx'

export const dynamic = 'force-dynamic'

const notices: Record<GroupNotice, string> = {
  ...writeNotices,
  invalid: "A group's name is 1 to 40 lowercase letters, digits and dashes, and a member is a person or a group of this sandbox.",
  unknown: 'This group is no longer in your sandbox, perhaps after a reset in another tab.',
  exists: 'This sandbox already has a group by that name.',
  'groups-full': 'This sandbox has 30 groups, the most it can hold.',
  'nesting-full': 'This sandbox has 100 groups inside groups, the most it can hold. Remove one first.',
  busy: "Another change to this sandbox's groups is still running. Try again in a moment.",
  'keymaker-unavailable': keymakerUnavailable,
}

const labelOf = (member: Subject): string => (member.type === 'user' ? personNames[member.person] : `group ${member.group}`)

export default async function GroupsPage() {
  const session = await currentSession()
  if (session === undefined) redirect('/')
  if (pageLoads.take(session.key) === undefined) return <TooManyPageLoads sandbox={session.sandbox} />
  const { sandbox } = session
  const groups = await demoGroups().of(sandbox)
  const names = groups.map(({ name }) => name)

  return (
    <>
      <Bar sandbox={sandbox} now={new Date()} />
      <main>
        <h1>Groups</h1>
        <p className="notice">Each group's members, from one snapshot. Groups may hold groups, and may loop.</p>
        <p className="notice">Anyone in this sandbox can edit any group, and that changes who can view what is shared with it.</p>
        {groups.map((group) => (
          <section key={group.name}>
            <h2>{group.name}</h2>
            {group.members.length === 0 && <p>No members yet.</p>}
            <ul className="tuples">
              {group.members.map((member) => (
                <li key={shown(member)}>
                  {labelOf(member)}
                  <ActionForm action={changeMembers} notices={notices} className="inline">
                    <input type="hidden" name="group" value={group.name} />
                    <input type="hidden" name="op" value="delete" />
                    <input type="hidden" name="member" value={shown(member)} />
                    <button type="submit" className="quiet">
                      Remove
                    </button>
                  </ActionForm>
                </li>
              ))}
            </ul>
            <ActionForm action={changeMembers} notices={notices} className="change">
              <input type="hidden" name="group" value={group.name} />
              <input type="hidden" name="op" value="touch" />
              <select name="member" aria-label={`A new member of ${group.name}`}>
                <SubjectOptions groups={names} />
              </select>
              <button type="submit">Add member</button>
            </ActionForm>
          </section>
        ))}
        <section>
          <h2>A new group</h2>
          <ActionForm action={createGroup} notices={notices} className="change">
            <input name="name" aria-label="Name" placeholder="designers" required maxLength={40} pattern="[a-z0-9\-]{1,40}" />
            <button type="submit">Create group</button>
          </ActionForm>
        </section>
      </main>
    </>
  )
}
