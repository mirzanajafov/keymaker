'use client'

import { useRouter } from 'next/navigation'
import { startTransition } from 'react'
import { PageFailed } from './page-failed.tsx'

export default function Failed({ reset }: { reset: () => void }) {
  const router = useRouter()
  const retry = () => {
    startTransition(() => {
      router.refresh()
      reset()
    })
  }
  return <PageFailed retry={retry} />
}
