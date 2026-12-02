import { currentSandbox } from '../server/session.ts'
import { PageNotFound } from './page-not-found.tsx'

export default async function NotFound() {
  return <PageNotFound sandbox={await currentSandbox()} />
}
