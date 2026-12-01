import { shown } from '../server/names.ts'
import { people, personNames } from '../server/people.ts'

export function SubjectOptions({ groups }: { groups: readonly string[] }) {
  return (
    <>
      <optgroup label="People">
        {people.map((person) => (
          <option key={person} value={shown({ type: 'user', person })}>
            {personNames[person]}
          </option>
        ))}
      </optgroup>
      <optgroup label="Groups">
        {groups.map((group) => (
          <option key={group} value={shown({ type: 'group', group })}>
            {group}
          </option>
        ))}
      </optgroup>
    </>
  )
}
