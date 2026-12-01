import type { ShownStep, ShownWalk } from '../server/trace.ts'

function Step({ step }: { step: ShownStep }) {
  return (
    <li>
      <code>{step.question}</code> <strong>{step.answer}</strong> <span className="where">{step.where}</span>
      {step.children.length > 0 && (
        <ol>
          {step.children.map((child, place) => (
            <Step key={`${child.question} ${String(place)}`} step={child} />
          ))}
        </ol>
      )}
    </li>
  )
}

export function Walk({ walk }: { walk: ShownWalk }) {
  return (
    <section className="walk">
      <h2>The check that answered</h2>
      <p className="summary">{walk.summary}</p>
      {walk.root !== undefined && (
        <ol className="steps">
          <Step step={walk.root} />
        </ol>
      )}
    </section>
  )
}
