# Keymaker

The name comes from The Matrix, where one character cuts keys and each key opens exactly one door. Authorization is that job for a whole company: every person, every document, exactly the right doors.

Every SaaS app ends up answering "can this person read this document?". It starts as an owner column. Then come folders, sharing with a team, teams inside teams, and "everyone in engineering except the contractors", and the answer turns into a walk over a graph that changes all the time. Google's Zanzibar paper describes how they handle it: permissions stored as relation tuples ("Bob is a viewer of the plans folder"), a small schema that says how relations imply each other, and a check answered by walking the tuples. SpiceDB and OpenFGA are open-source systems built on it. I wanted to build the model myself, on one Postgres, to find out which parts are really hard and to measure them.

The walk isn't the hard part. The hard part is what the paper calls the "new enemy" problem. Alice removes Bob from a document and then writes something secret in it. Any cache, replica or index that is a little behind still says Bob can see the document, and he reads the secret. Zanzibar's answer is the zookie: the content write stores a token for a snapshot that already includes the removal, and a check that carries the token is evaluated at a snapshot at least that fresh. That guarantee is the center of this project, and most of the work went into showing it holds through every cache, index and snapshot choice, not just saying so.

What's in the repo:

- **The service**, in TypeScript (NestJS on Fastify) with Postgres 18, with six calls: Check, Write, Read, Expand, LookupResources and Watch.
- **A randomized proof** that runs concurrent clients against the real service and compares every answer with a separate, deliberately plain evaluator, plus 16 bugs I planted on purpose to show the proof catches them.
- **Benchmarks** on my laptop, including SpiceDB on the same machine with the same schema file and the same load.
- **A small shared-documents demo** where a visitor shares and revokes, sees the walk behind every answer, and replays the new enemy race with the protection on and off. It isn't deployed yet.

## How it works

### The model

A tuple is `object#relation@subject`, where a subject is a user or a set like `group:eng#member`. The schema is a subset of SpiceDB's syntax, so the same file runs on both systems. I wrote the lexer, parser and validator myself, with errors that point at a line and column. SpiceDB v1.57.1 accepted all 12 schemas my compiler's tests accept. The validator is stricter on purpose in a few places: it refuses a cycle through the right side of an exclusion, since "banned unless banned" has no answer. The demo and the benchmarks use this one:

```
definition user {}

definition group {
  relation member: user | group#member
}

definition folder {
  relation parent: folder
  relation owner: user
  relation editor: user | group#member
  relation viewer: user | group#member
  permission edit = owner + editor + parent->edit
  permission view = edit + viewer + parent->view
}

definition document {
  relation folder: folder
  relation owner: user
  relation editor: user | group#member
  relation viewer: user | group#member
  relation banned: user | group#member
  permission edit = (owner + editor + folder->edit) - banned
  permission view = (edit + viewer + folder->view) - banned
}
```

### Revisions in Postgres

Every read happens at a revision, and a zookie names one. The trap is that a Postgres sequence isn't commit order. A transaction can take revision 41 and commit after 42, so a snapshot "at 42" would change after the fact, and Bob reads the secret. That is the first of the planted bugs.

I compared three ways out: serializing writes on one counter row, per-tuple `xid8` visibility with `pg_snapshot` (SpiceDB's approach), and a single writer. I chose the counter row. `UPDATE revision_head SET rev = rev + 1 RETURNING rev` holds the row lock until commit, so revisions follow commit order with no gaps, and a revision is a plain integer everywhere. The price is that writes are serial and each one waits for its own WAL flush. I built the `xid8` scheme as a prototype only to measure that price, and it's in the numbers below. If writes ever need more, I'd add a single writer on top of the counter, not switch schemes.

### Consistency and zookies

There are four modes: `minimize_latency` (the default, a snapshot quantized to a 1 s window so caches can share it), `at_least_as_fresh` with a zookie, `fully_consistent`, and `at_exact_snapshot`. The window is computed in Postgres from the same clock that stamps each revision. In the demo, saving a version runs a fully consistent check right before the save, and that check's snapshot becomes the version's zookie. The guarantee covers content written after a revoke, not the instant of the revoke: Bob can still read what was there before it for up to one window.

A zookie is 18 characters of base64url: a version byte, an epoch and a revision. It has no signature, since it carries no authority, and a made-up one can only pick another committed snapshot. The epoch is there for restores. A restore loses the writes after the dump and hands their revision numbers out again, so it opens a new epoch, and a token from the lost history is refused instead of naming a different write.

### The check

The walk is set-at-a-time. It asks Postgres for an object's subjects for a relation in one query, batched per parent object, with at most 8 queries in flight and a 5 s deadline. It stops as soon as it has an answer: 20 subgroups with the user in the first cost 5 queries instead of 44.

Two caches sit in front of it, one for answers and one for the tuple lists the walk reads. Both are keyed by revision, so there's no invalidation and no TTL. A cache whose key leaves out the revision is exactly the mistake the paper warns about, and two of the planted bugs are that. Identical checks in flight share one evaluation, but a check only ever waits for an older one, which is wait-die from database locking without the dying, so cycles can't deadlock it.

Groups may form cycles. A step that reaches an object already on its path answers no, which gives exactly the least fixed point. An answer that depended on such a cut is never cached or shared, by the same bookkeeping as Tarjan's lowlink. A walk deeper than 64 returns `depth_exceeded`, never a silent no.

### Nested groups

Long chains of groups inside groups are what make a walk slow, so there's also a flattened group index in memory, in the spirit of the paper's Leopard. It keeps two maps, member to group and group to group, and answers with one intersection. It follows the change log through `LISTEN/NOTIFY` with a 100 ms poll as backup, and its entries are versioned, so it answers only for snapshots it has applied. Its costs are real: memory grows with the square of a chain's length, it's rebuilt on every start, and it keeps history for the GC window. Under nesting churn on a wide world that history grew by about 1,000 entries a write. A recursive CTE per check is the third arm, and `GROUP_MODE=index|walk|cte` picks one.

Garbage collection removes deleted tuple versions once they're older than an hour, but never past a snapshot that is still being read or past what the index has applied.

## Does it hold?

The proof runs 8 clients against the real service and real Postgres, on small worlds where everything collides, with garbage collection at full pressure and delay points that turn races that would take hours by chance into ones that happen every few seconds. It records everything and verifies afterwards: every answer has to match the reference evaluator at the snapshot it names, no snapshot may be older than its mode allows, and new enemy cases are checked directly. A failure is reproduced from the record, not the seed.

The reference evaluator is written apart from the engine and as plainly as I could: it iterates to a fixed point, layer by layer. An ESLint rule stops it from importing anything but the schema parser, so its independence is checked, not promised. A run with a zero in any coverage counter doesn't count, so a clean run has to have actually gone through the cache joins, the index, GC, the refused snapshots and the rest.

Then I broke it on purpose. Each planted bug is a switch in the engine, off by default:

| bug | what it breaks | median catch | slowest |
|---|---|---|---|
| `sequence-revision` | revisions from a sequence, with no lock on the head row | 0.30 s | 0.96 s |
| `quantize-ignores-zookie` | `at_least_as_fresh` uses the window even when it's older than the zookie | 0.07 s | 1.75 s |
| `cache-no-revision` | the answer cache's key leaves out the revision | 0.02 s | 0.93 s |
| `read-cache-no-revision` | the read cache's key leaves out the revision | 0.07 s | 1.27 s |
| `cut-cached` | answers that depended on a cycle cut are cached | 0.42 s | 1.14 s |
| `dedup-across-revisions` | in-flight sharing keyed without the revision | 0.35 s | 3.77 s |
| `dedup-any-check` | a check waits for its own or a younger check's work | 0.02 s | 0.18 s |
| `cut-shared` | a waiting check uses a shared answer that isn't exact | 1.03 s | 3.75 s |
| `stale-index` | the index answers for snapshots it hasn't applied | 1.31 s | 6.97 s |
| `index-delete-shortcut` | un-nesting a group forgets its subgroups | 3.15 s | 7.06 s |
| `gc-early` | GC ignores snapshots still being read | 1.46 s | 7.65 s |
| `gc-past-index` | GC collects a revoke before the index has read it | 1.54 s | 4.04 s |
| `expand-reuses-cut` | Expand reuses an expansion that a cycle cut on another path | 22.71 s | 74.61 s |
| `lookup-unchecked` | LookupResources returns candidates without checking them | 0.36 s | 1.79 s |
| `lookup-skips-usersets` | LookupResources ignores shares to groups | 0.40 s | 2.65 s |
| `watch-head-read-late` | Watch reads its rows and then head in two statements | 0.47 s | 2.54 s |

That's the final spread, at commit `461bbd2`: 16 bugs over 20 fresh seeds each, 320 runs, all caught and none missed. Each bug also has two deterministic tests, one per switch position, driven by barriers instead of sleeps. With every bug off, a four-hour run at `c2fa144` did 8,166,161 operations (7,157,598 checks, 505,096 writes and the rest reads, lookups, expands and watches) without a violation. A 2-minute run of the same harness goes into every CI run.

The first four-hour run died at 233 minutes on V8's heap limit. A heap snapshot showed 201,221 `AbortSignal`s held in a set inside Node: `AbortSignal.any()` over an `AbortSignal.timeout` keeps every signal it derives, about 160 bytes an operation, so about 1.2 GB over the run. Deadlines now come from a plain controller, and a lint rule bans `AbortSignal.timeout`. In an offline test of 300,000 checks, memory went from 1,544.8 MiB to 14.5 MiB.

## How fast is it?

Everything below ran on my laptop (an i7-1270P with 32 GB, Docker Desktop on WSL2), never on a server: three interleaved sessions per experiment, medians reported, with load from k6 at a constant arrival rate and runs with dropped requests thrown out. Latency cells run at 50 checks a second. The raw results are committed under `bench/results/`.

**Depth.** A chain of nested groups, walk only, p50 / p99 in ms:

| world | allowed | denied | queries a check |
|---|---|---|---|
| depth-1 | 4.54 / 6.89 | 4.56 / 6.95 | 10 |
| depth-8 | 6.57 / 10.8 | 6.36 / 10.5 | 24 |
| depth-32 | 15.0 / 28.7 | 14.9 / 28.2 | 72 |

Two queries a level, about 0.34 ms of p50 a level. I'd predicted about 10 ms at depth 32 and got 15, because I forgot the floor: a depth-1 check already costs 4.5 ms and 10 queries for the document's and folder's own relations.

**The index against the walk.** The index is flat: 4.0 to 4.4 ms at p50 and 8 or 9 queries on every world, so 4.28 / 6.57 ms at depth 32 against the walk's 16.03 / 28.2. Postgres spent 7.2 to 7.7 CPU seconds on a depth-32 cell through the index against 37.5 to 37.7 through the walk, and the CTE came in 0.3 to 0.9 ms above the index. I'd expected the index under 1 ms, and that was wrong for the same reason as above: the groups stop costing anything, but the document's own relations still need their queries. Building it takes 89 ms for a chain of 1,500 groups. The first version replayed every tuple through the incremental path and took 21 s.

**Width.** A group with 10,000 subgroups costs no more queries than one with 10 (12 a check), but the server's CPU a check grows from 2.5 ms to 23.5 ms for a grant and 40.3 ms for a denial, since a denial has to rule out every branch. At 50 a second that denial isn't sustainable: it served about 44 a second.

**Writes.** One counter row against per-tuple `xid8`, in writes a second:

| writers × tuples a write | counter row | `xid8` prototype |
|---|---|---|
| 1 × 1 | 209 | 241 |
| 16 × 1 | 213 | 2,302 |
| 64 × 1 | 185 | 3,232 |
| 64 × 100 | 97.5 | 940 |

The counter row is flat at about 210 to 230 a second from 1 to 16 writers and pays one WAL flush a write. The prototype reaches 13 times its single writer, and at 64 writers of 100 tuples its p99 is 126 ms against the counter's 3,059 ms. I'd predicted "a few hundred to a thousand" for the counter, and it came in at the bottom of that and below. That is the price of plain integer revisions, and I think it's the right trade for a system where checks outnumber writes by orders of magnitude, but it's a real ceiling. The prototype only measures the write path: it has no checks, caches or zookies, so it shows the ceiling and nothing else.

**Caches and the window.** On `org`, a generated company of 100,000 users, 10,000 groups, 50,000 folders and 1,000,000 documents (3,461,625 tuples), at 100 checks a second with 1% writes:

| freshness | p50 | p99 | queries a check |
|---|---|---|---|
| fully consistent | 6.49 ms | 19.1 ms | 20.5 |
| 1 s window | 6.29 ms | 18.6 ms | 20.5 |
| 5 s window | 5.64 ms | 18.1 ms | 18.9 |
| 10 s window | 5.23 ms | 17.3 ms | 18.0 |

At one write a second a 1 s window reads like fully consistent, and only 5 and 10 s start to pay. The surprise was the answer cache: on a world this big it barely helps across requests, while it evicts over 20,000 times a cell. Sharing in-flight work matters far more when many people hit one folder: on a hot folder it cut queries 6.2 times and p50 from 593 ms to 112. A check that carries a fresh zookie pays 1.60 ms more at p50 when 1% of checks do it and 2.17 ms at 10%, since its tuple lists aren't cached yet.

**Memory.** I estimated about 200 bytes per cache entry. A measurement said 368 per answer, 360 per empty tuple list and 202 per subject in one, so the default caps hold about 149 MB, not 60. For the demo's 256 MB container I measured the service under that limit with both caches overfilled: 228 MiB at the defaults and 104 MiB with both caps at 20,000, so production runs with 20,000.

**SpiceDB.** v1.57.1 on the same laptop, schema file and load, once with settings matched to mine and once with its own defaults:

| p50 / p99 in ms | Keymaker, walk | Keymaker, index | SpiceDB |
|---|---|---|---|
| depth-1, allowed | 3.96 / 5.89 | 3.65 / 5.50 | 2.32 / 5.03 |
| depth-32, allowed | 17.9 / 30.1 | 3.70 / 5.48 | 20.1 / 27.4 |
| width-1000, denied | 12.2 / 17.1 | 3.56 / 5.37 | 7.40 / 11.0 |
| members-100000, allowed | 4.95 / 7.02 | 3.85 / 5.84 | 11.8 / 15.2 |
| `org`, 1 s window | 6.85 / 20.1 | | 5.75 / 12.7 |
| `org`, hot document | 600 / 685 | | 996 / 1,285 |

SpiceDB answers first on shallow worlds and on `org`, by 0.7 to 2.2 ms at p50 there, and it held at least 3,200 checks a second on depth-1 against my 400. Depth costs its walk about what it costs mine, and the index beats both from a few levels down. On `org` it spends about four times my server's CPU a check and three times the Postgres CPU, and both systems top out at 200 a second there, so the extra CPU doesn't buy more throughput. Mine is faster on both hot cells. Part of this is a comparison of runtimes, Go on every core against one Node event loop, and I don't think that part says anything about the design. I expected it to win every row, and it won most of them.

## The demo

The demo is a small company in a sandbox per visitor: Alice, Bob, Charlie and Dana, the groups `eng`, `eng-backend` inside it and `contractors`, two folders and a few documents. Nobody signs in, and the sandbox belongs to an anonymous cookie. You can act as any of the four, see what's shared with them, open a document and see the walk behind the answer (each step, where it came from and how long it took), share and revoke as an editor with "who can view, and why" spelled out, make groups (cycles allowed), and play the new enemy race: one lane checks with the version's zookie and is denied, the other checks at the snapshot just before the revoke, the way a cache 2 seconds behind would, and shows the secret.

It's a Next.js app in front of the service. The browser never talks to the service, which sits on a private network behind a service token. Each sandbox is capped (30 groups, 100 nestings, 20 versions a document) and lives 2 hours idle or 24 at most, and opens, writes, plays and page loads are rate limited. I checked every page and state in a real browser at phone and desktop width in both themes, a pass of 132 screenshots with automated overflow, contrast and console checks, and it found real bugs.

What the demo can't show: speed at scale (one small sandbox on a shared server, so its times are real but they aren't a benchmark), a real race (the demo plays it in order, the proof runs real interleavings), the planted bugs, everyday staleness, garbage collection and restores, deep and wide groups, and real sign-in.

For production there's a compose override with no published ports and secrets from a mode-600 `.env`, a daily `pg_dump` of both schemas, a restore that opens a new epoch above every one it has seen, a restore check that compares a fresh dump's restore with the live database (head, live tuple count and an MD5 over the live tuples), and a `deploy.sh` that builds, backs up, starts, health-checks and rolls back, restoring the pre-deploy dump only when the failed release added a migration the old one can't run with.

## Running it

You need Docker and Node 24 (pnpm comes through corepack).

```bash
corepack enable
pnpm install
docker compose up -d        # Postgres on 127.0.0.1:5460, the service on 127.0.0.1:3160

pnpm test                   # unit tests
pnpm test:db                # tests against the compose Postgres
pnpm test:harness           # the proof: a clean run and a catch of every planted bug
sh tools/ci.sh              # every check, the images and the backup test in clean containers
```

The demo, against the compose service:

```bash
DATABASE_URL=postgresql://keymaker:keymaker@127.0.0.1:5460/keymaker \
KEYMAKER_URL=http://127.0.0.1:3160 \
KEYMAKER_SERVICE_TOKEN=dev-only-service-token-not-a-secret \
pnpm --filter @keymaker/web dev   # http://127.0.0.1:3161
```

The service reads `GROUP_MODE` (`index`, `walk` or `cte`), `CHECK_CACHES` and `CHECK_DEDUP` (`on` or `off`), `QUANTUM_MS`, `GC_WINDOW_MS`, `ANSWER_CACHE_ENTRIES` and `SHARED_READ_CACHE_SUBJECTS`. The benchmarks run through `pnpm bench:once` for one cell and `pnpm bench:session` for a whole experiment.

## API

Every call takes JSON and a `Bearer` service token. Objects, subjects and tuples travel as strings in the notation above.

```bash
curl -s localhost:3160/v1/write -H 'authorization: Bearer dev-only-service-token-not-a-secret' \
  -H 'content-type: application/json' -d '{"updates":[{"op":"touch","tuple":"document:roadmap#viewer@user:bob"}]}'
# {"writtenAt":"AQAAAAEAAAAAAAAAAQ"}

curl -s localhost:3160/v1/check -H 'authorization: Bearer dev-only-service-token-not-a-secret' \
  -H 'content-type: application/json' \
  -d '{"resource":"document:roadmap","permission":"view","subject":"user:bob","consistency":{"mode":"at_least_as_fresh","zookie":"AQAAAAEAAAAAAAAAAQ"}}'
# {"allowed":true,"checkedAt":"AQAAAAEAAAAAAAAAAQ"}
```

| | |
|---|---|
| `POST /v1/check` | `{ resource, permission, subject, consistency?, trace? }`, the answer and the snapshot it was taken at, with the walk if `trace` is set |
| `POST /v1/write` | `{ updates, preconditions? }`, atomic, up to 1,000 `create`, `touch` or `delete` updates, preconditions `must_exist` and `must_not_exist` |
| `POST /v1/read` | `{ filter, consistency?, cursor?, limit? }`, tuples matching a filter, paged at one snapshot |
| `POST /v1/expand` | `{ resource, permission, consistency? }`, the whole tree that answers a check, up to 1,000 nodes |
| `POST /v1/lookup-resources` | `{ resourceType, permission, subject, consistency?, cursor?, limit? }`, which objects a subject can reach |
| `GET /v1/watch?after=&waitMs=` | the changes after a zookie, whole revisions at a time, long-polled up to 30 s |
| `GET /health` | liveness |

Errors come back as `{ code, message }` with one HTTP status per code: `revision_from_future` for a zookie from a history this database doesn't have, `revision_expired` for one older than garbage collection keeps, `depth_exceeded`, and the usual ones.

## What's where

```
apps/keymaker/     the service: api, schema, check, groups, lookup, store (all the SQL), planted bugs, migrations
apps/web/          the demo, Next.js App Router, with the gate in front of it
packages/migrate/  the migration runner both apps use
packages/zookie/   the one zookie codec
proof/             the reference evaluator, the harness and the verifier
bench/             world generator, k6 scripts, SpiceDB setup, the xid8 prototype, results
deploy/            deploy.sh, backups, restore and the restore check
tools/             ci.sh and the comment check
```

## Not done, and what I'd do next

One region and one Postgres primary, so no replicas, no distributed cache and no dispatch between processes. No caveats or attributes, no wildcards, no schema changes through the API, and no LookupSubjects or bulk check. The worlds are generated, every number comes from one laptop, and the demo isn't live yet.

Next, roughly in order: put the demo online, try named prepared statements (planning is 0.13 to 0.25 ms a statement), give `org` a bigger pool or fewer queries a check to move its 200-a-second ceiling, a single writer in front of the counter row if writes ever need it, and OpenFGA next to SpiceDB in the comparison.
