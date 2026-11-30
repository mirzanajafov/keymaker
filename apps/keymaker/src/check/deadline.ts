export async function withDeadline<T>(ms: number, work: (deadline: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController()
  const timer = setTimeout(() => {
    deadline.abort()
  }, ms).unref()
  try {
    return await work(deadline.signal)
  } finally {
    clearTimeout(timer)
  }
}
