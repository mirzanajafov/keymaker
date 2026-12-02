import { Fragment } from 'react'

export function TupleText({ text }: { text: string }) {
  return (
    <code>
      {text.split(/(?<=[:#@])/).map((part, place) => (
        <Fragment key={place}>
          {place > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </code>
  )
}
