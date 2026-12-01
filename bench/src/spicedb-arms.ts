import { defaultCacheCapacities } from '@keymaker/service/check/cache-capacities'
import { defaultQuantumMs } from '@keymaker/service/config'
import type { SpiceDbSettings } from './lab.ts'

export type SpiceDbTransport = 'grpc' | 'http'

export interface SpiceDbArm {
  transport: SpiceDbTransport
  setup: 'matched' | 'shipped'
}

const measuredEntryBytes = { answer: 368, emptySharedRead: 360, sharedReadSubject: 202 }

export const keymakerCacheBudgetBytes =
  defaultCacheCapacities.answers * measuredEntryBytes.answer +
  defaultCacheCapacities.sharedReads * (measuredEntryBytes.emptySharedRead + measuredEntryBytes.sharedReadSubject)

const matchedReadConnections = 10

export function spiceDbSettingsOf({ setup }: SpiceDbArm, quantumMs: number | undefined, dispatchCache: boolean): SpiceDbSettings {
  const asked = { quantumMs: quantumMs ?? defaultQuantumMs, dispatchCache }
  if (setup === 'shipped') return asked
  return {
    ...asked,
    readConnections: matchedReadConnections,
    maxStalenessPercent: 0,
    ...(dispatchCache ? { dispatchCacheMaxCostBytes: keymakerCacheBudgetBytes } : {}),
  }
}
