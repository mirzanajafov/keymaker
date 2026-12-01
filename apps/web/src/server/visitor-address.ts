import { visitorHeader } from '../../gate/admission.ts'

export function visitorAddress(headers: Headers): string | undefined {
  return headers.get(visitorHeader) ?? undefined
}
