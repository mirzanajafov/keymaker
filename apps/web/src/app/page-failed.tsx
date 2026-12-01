import Link from 'next/link'

export function PageFailed({ retry }: { retry: () => void }) {
  return (
    <main>
      <h1>This page could not load</h1>
      <p className="notice">Keymaker or the database may not be answering. Try again in a moment.</p>
      <p>
        <button type="button" onClick={retry}>
          Try again
        </button>
      </p>
      <p>
        <Link href="/">Back to the front page</Link>
      </p>
    </main>
  )
}
