export function deadlineAfter(ms: number): AbortSignal {
  const deadline = new AbortController()
  setTimeout(() => {
    deadline.abort()
  }, ms).unref()
  return deadline.signal
}
