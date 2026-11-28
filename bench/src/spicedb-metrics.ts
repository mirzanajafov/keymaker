interface Sample {
  name: string
  labels: Map<string, string>
  value: number
}

interface PoolReading {
  acquires: number
  emptyAcquires: number
  emptyAcquireWaitMs: number
  acquired: number
  maxConns: number
}

interface SpiceDbReading {
  cpuSeconds: number
  checks: number
  dispatches: number
  dispatchCache: { hits: number; misses: number }
  datastoreQueries: number
  gcRuns: number
  reflectionsStarted: number
  pools: { read: PoolReading; write: PoolReading }
}

interface PoolStats {
  acquires: number
  emptyAcquires: number
  emptyAcquireWaitMs: number
  acquired: { before: number; after: number }
  maxConns: { before: number; after: number }
}

export interface SpiceDbStats extends Omit<SpiceDbReading, 'pools'> {
  pools: { read: PoolStats; write: PoolStats }
}

const sampleLine = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/
const labelPair = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g

function samplesIn(text: string): Sample[] {
  return text
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [, name, labels = '', value] = sampleLine.exec(line) ?? []
      if (name === undefined || value === undefined) throw new Error(`SpiceDB's metrics have a line that isn't a sample: ${line}`)
      return { name, labels: new Map([...labels.matchAll(labelPair)].map(([, label = '', text = '']) => [label, text])), value: Number(value) }
    })
}

type Wanted = (labels: Map<string, string>) => boolean

const anyLabels: Wanted = () => true

function sumOf(samples: readonly Sample[], name: string, wanted = anyLabels): number {
  return samples.filter((sample) => sample.name === name && wanted(sample.labels)).reduce((sum, { value }) => sum + value, 0)
}

function requiredSumOf(samples: readonly Sample[], name: string, wanted = anyLabels): number {
  if (!samples.some((sample) => sample.name === name && wanted(sample.labels))) throw new Error(`SpiceDB's metrics have no ${name}`)
  return sumOf(samples, name, wanted)
}

const labelled =
  (label: string, value: string): Wanted =>
  (labels) =>
    labels.get(label) === value

function poolIn(samples: readonly Sample[], usage: 'read' | 'write'): PoolReading {
  const ofPool = labelled('pool_usage', usage)
  return {
    acquires: requiredSumOf(samples, 'pgxpool_acquire_count', ofPool),
    emptyAcquires: requiredSumOf(samples, 'pgxpool_empty_acquire', ofPool),
    emptyAcquireWaitMs: requiredSumOf(samples, 'pgxpool_empty_acquire_wait_time_ns', ofPool) / 1e6,
    acquired: requiredSumOf(samples, 'pgxpool_acquired_conns', ofPool),
    maxConns: requiredSumOf(samples, 'pgxpool_max_conns', ofPool),
  }
}

export function parseSpiceDbMetrics(text: string): SpiceDbReading {
  const samples = samplesIn(text)
  return {
    cpuSeconds: requiredSumOf(samples, 'process_cpu_seconds_total'),
    checks: requiredSumOf(samples, 'grpc_server_handled_total', labelled('grpc_method', 'CheckPermission')),
    dispatches: sumOf(samples, 'spicedb_services_dispatches_sum'),
    dispatchCache: {
      hits: sumOf(samples, 'spicedb_cache_hits_total', labelled('cache', 'dispatch')),
      misses: sumOf(samples, 'spicedb_cache_misses_total', labelled('cache', 'dispatch')),
    },
    datastoreQueries: requiredSumOf(samples, 'spicedb_datastore_query_latency_count'),
    gcRuns: sumOf(samples, 'spicedb_datastore_gc_duration_seconds_count'),
    reflectionsStarted: sumOf(samples, 'grpc_server_started_total', (labels) => labels.get('grpc_service')?.startsWith('grpc.reflection.') === true),
    pools: { read: poolIn(samples, 'read'), write: poolIn(samples, 'write') },
  }
}

function poolDuring(before: PoolReading, after: PoolReading): PoolStats {
  return {
    acquires: after.acquires - before.acquires,
    emptyAcquires: after.emptyAcquires - before.emptyAcquires,
    emptyAcquireWaitMs: after.emptyAcquireWaitMs - before.emptyAcquireWaitMs,
    acquired: { before: before.acquired, after: after.acquired },
    maxConns: { before: before.maxConns, after: after.maxConns },
  }
}

export function spiceDbStatsDuring(before: SpiceDbReading, after: SpiceDbReading): SpiceDbStats {
  return {
    cpuSeconds: after.cpuSeconds - before.cpuSeconds,
    checks: after.checks - before.checks,
    dispatches: after.dispatches - before.dispatches,
    dispatchCache: { hits: after.dispatchCache.hits - before.dispatchCache.hits, misses: after.dispatchCache.misses - before.dispatchCache.misses },
    datastoreQueries: after.datastoreQueries - before.datastoreQueries,
    gcRuns: after.gcRuns - before.gcRuns,
    reflectionsStarted: after.reflectionsStarted - before.reflectionsStarted,
    pools: { read: poolDuring(before.pools.read, after.pools.read), write: poolDuring(before.pools.write, after.pools.write) },
  }
}
