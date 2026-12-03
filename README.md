# Keymaker

The name comes from The Matrix, where one character cuts keys and each key opens exactly one door.

I wanted to build Zanzibar-style authorization myself, on one Postgres, to find out which parts are really hard and to measure them. Every SaaS app ends up answering "can this person read this document?". It starts as an owner column. Then come folders, sharing with a team, teams inside teams, and "everyone in engineering except the contractors", and the answer turns into a walk over a graph that changes all the time. Google's Zanzibar paper stores permissions as relation tuples ("Bob is a viewer of the plans folder"), uses a small schema to say how relations imply each other, and answers a check by walking the tuples. SpiceDB and OpenFGA are open-source systems built on it.

The walk turned out to be the easy part. The hard part is what the paper calls the "new enemy" problem. Alice removes Bob from a document and then writes something secret in it. A cache, replica or index that is a little behind still says Bob can see the document, and he reads the secret. Zanzibar's answer is the zookie. The content write stores a token for a snapshot that already includes the removal, and a check that carries the token is evaluated at a snapshot at least that fresh. That guarantee is the center of this project, and most of the work went into a test-backed argument that it holds through every cache, index and snapshot choice the system makes.

What's in the repo:

- **The service**, in TypeScript (NestJS on Fastify) with Postgres 18, with six calls: Check, Write, Read, Expand, LookupResources and Watch.
- **The proof.** A harness runs concurrent clients against the service's real modules and compares every answer with a separate, deliberately plain evaluator. It comes with 16 bugs I planted on purpose to show the harness catches them.
- **Benchmarks** on my laptop, including SpiceDB on the same machine with the same schema file and the same load.
- **A small shared-documents demo** where a visitor shares and revokes, sees the walk behind every answer, and replays the new enemy race with the protection on and off. It runs at [keymaker.najafov.dev](https://keymaker.najafov.dev).

## How it works

### Why TypeScript and HTTP

I wrote the service in TypeScript with NestJS. My portfolio already has two Go projects, the demo is a Next.js app, and one language means one toolchain and API types shared between the two. The cost is one event loop per process. A check waiting on Postgres costs nothing while it waits, but CPU work like cache bookkeeping or intersecting large group sets holds up every other request. I expected that to show at p99, but I haven't separated it out. On `org` the event loop's delay was 0.99 ms at p99, and what capped both systems at 200 a second was the connection pool. More cores means more processes, each with its own cache and index. NestJS itself costs about 0.16 to 0.19 ms of CPU a request on top of plain Fastify, a quarter to a third of an empty endpoint's CPU. Go would have used every core in one process, and the comparison with SpiceDB would have been closer to like for like.

The API is HTTP with JSON, not gRPC. It works with curl, the demo and the load generator need no generated code, and Watch works as a long poll. The cost is more bytes and more parsing than protobuf. For SpiceDB, its HTTP gateway read 0.3 ms slower at p50 than its gRPC API on the small uncached worlds, and on `org` it cost nothing measurable.

### The model

A tuple is `object#relation@subject`, where a subject is a user or a set like `group:eng#member`. The schema is a subset of SpiceDB's syntax, so the same file runs on both systems. I wrote the lexer, parser and validator myself, with errors that point at a line and column. SpiceDB v1.57.1 accepted all 12 schemas my compiler's tests accept.

The subset is stricter than SpiceDB in a few places, so that every schema Keymaker accepts means the same thing in SpiceDB. Different operators can't be mixed without parentheses, an arrow is one step, and SpiceDB's keywords can't be used as names. Separately, the validator rejects any cycle through the subtracted side of an exclusion, since "banned if not banned" has no answer. The demo and the benchmarks use this schema:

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

I compared three ways out: serializing writes on one counter row, per-tuple `xid8` visibility with `pg_snapshot` (SpiceDB's approach), and a single writer. I chose the counter row. `UPDATE revision_head SET rev = rev + 1 RETURNING rev` holds the row lock until commit, so revisions follow commit order with no gaps, and a revision is a plain integer everywhere. The price is that writes are serial and each one waits for its own WAL flush. I built the `xid8` scheme as a prototype only to measure that price, and it's in the numbers below. If writes ever need more, I'd put a single writer in front of the counter row rather than switch schemes.

### Consistency and zookies

There are four modes. `minimize_latency` is the default: a snapshot quantized to a 1 s window, so checks in the same window can share cached work. `at_least_as_fresh` takes a zookie, `fully_consistent` reads at head, and `at_exact_snapshot` reads at exactly the zookie's revision. The window is computed in Postgres from the same clock that stamps each revision.

In the demo, saving a version runs a fully consistent check right before the save, and that check's snapshot becomes the version's zookie. The guarantee covers content written after a revoke. It doesn't cover the instant of the revoke: Bob can still read what was there before it for up to one window.

A zookie is 18 characters of base64url: a version byte, an epoch and a revision. It has no signature, since it carries no authority, and a made-up one can only pick another committed snapshot. The epoch is there for restores. A restore loses the writes after the dump and hands their revision numbers out again, so it opens a new epoch, and a token from the lost history is refused instead of naming a different write.

### The check

The walk is set-at-a-time. It asks Postgres for an object's subjects for a relation in one query, batched per parent object, with at most 8 queries in flight and a 5 s deadline. It stops as soon as it has an answer, so 20 subgroups with the user in the first cost 5 queries instead of 44.

Two caches sit in front of it, one for answers and one for the tuple lists the walk reads. Both are keyed by revision, so there's no invalidation and no TTL. A cache key without the revision is exactly the mistake the paper warns about, and two of the planted bugs are that mistake. Identical checks in flight share one evaluation. A check only ever waits for an older one, so two checks can never end up waiting on each other, even on cyclic groups.

Groups may form cycles. A step that reaches an object already on its path answers no, which gives exactly the least fixed point. An answer that depended on such a cut is never cached or shared, by the same bookkeeping as Tarjan's lowlink. A walk deeper than 64 returns `depth_exceeded`, never a silent no.

### Nested groups

Long chains of groups inside groups are what make a walk slow, so there's also a flattened group index in memory, in the spirit of the paper's Leopard. It keeps two maps, member to group and group to group, and answers with one intersection. It follows the change log through `LISTEN/NOTIFY` with a 100 ms poll as backup. Its entries are versioned, so it answers only for snapshots it has applied.

Its costs are real. Memory grows with the square of a chain's length, it's rebuilt on every start, and it keeps history for the GC window, which under nesting churn on a wide world grew by about 1,000 entries a write. A recursive CTE per check is the third arm, and `GROUP_MODE=index|walk|cte` picks one.

Garbage collection removes deleted tuple versions once they're older than an hour, but never past a snapshot that is still being read, or past what the index has applied.

## Does it hold?

The harness runs 8 clients that call the service's modules in the same process, on real Postgres with real concurrency. The worlds are small so everything collides. Garbage collection runs at full pressure, and delay points turn races that would take hours by chance into ones that happen every few seconds. The harness records everything and verifies afterwards. Every answer has to match the reference evaluator at the snapshot it names, no snapshot may be older than its mode allows, and new enemy cases are checked directly. A failure is reproduced from the record.

The reference evaluator is written apart from the engine and as plainly as I could. It iterates to a fixed point, layer by layer, and an ESLint rule stops it from importing anything but the schema parser. A run with a zero in any coverage counter doesn't count, so a clean run has to have gone through the cache joins, the index, GC, the refused snapshots and the rest.

Then I broke it on purpose. Each planted bug is a switch in the engine, off by default. The table gives the operations the harness needed before its first catch, median and worst over 20 seeds, with the seconds after them. The seconds are their own median and worst, so the worst operations and the worst seconds can come from different seeds. Operations are the main number, since seconds move with the laptop's load.

| bug | what it breaks | median | worst |
|---|---|---|---|
| `sequence-revision` | revisions from a sequence, with no lock on the head row | 252.5 (0.30 s) | 856 (0.96 s) |
| `quantize-ignores-zookie` | `at_least_as_fresh` uses the window even when it's older than the zookie | 81 (0.07 s) | 1,003 (1.75 s) |
| `cache-no-revision` | the answer cache's key leaves out the revision | 37 (0.02 s) | 645 (0.93 s) |
| `read-cache-no-revision` | the read cache's key leaves out the revision | 61.5 (0.07 s) | 831 (1.27 s) |
| `cut-cached` | answers that depended on a cycle cut are cached | 234 (0.42 s) | 703 (1.14 s) |
| `dedup-across-revisions` | in-flight sharing keyed without the revision | 212.5 (0.35 s) | 1,910 (3.77 s) |
| `dedup-any-check` | a check waits for its own or a younger check's work | 19.5 (0.02 s) | 137 (0.18 s) |
| `cut-shared` | a waiting check uses a shared answer that isn't exact | 721 (1.03 s) | 2,204 (3.75 s) |
| `stale-index` | the index answers for snapshots it hasn't applied | 769 (1.31 s) | 3,043 (6.97 s) |
| `index-delete-shortcut` | un-nesting a group forgets its subgroups | 1,684 (3.15 s) | 3,735 (7.06 s) |
| `gc-early` | GC ignores snapshots still being read | 755.5 (1.46 s) | 3,320 (7.65 s) |
| `gc-past-index` | GC collects a revoke before the index has read it | 851.5 (1.54 s) | 2,067 (4.04 s) |
| `expand-reuses-cut` | Expand reuses an expansion that a cycle cut on another path | 10,713.5 (22.71 s) | 33,928 (74.61 s) |
| `lookup-unchecked` | LookupResources returns candidates without checking them | 209.5 (0.36 s) | 1,068 (1.79 s) |
| `lookup-skips-usersets` | LookupResources ignores shares to groups | 191 (0.40 s) | 1,173 (2.65 s) |
| `watch-head-read-late` | Watch reads its rows and then head in two statements | 229 (0.47 s) | 1,334 (2.54 s) |

That's the final spread, at commit `461bbd2`: 16 bugs over 20 fresh seeds each, 320 runs, all caught and none missed. Each bug also has two deterministic tests, one per switch position, driven by barriers instead of sleeps. A 2-minute clean run of the harness goes into every CI run.

With every bug off, a four-hour run at `c2fa144`, with 2 more clients going through the HTTP API, did 8,166,161 operations without a violation. That was 7,157,598 checks, 505,096 writes, 145,673 reads, 115,197 lookups, 108,366 expands, 80,552 watches and 53,679 refused exact snapshots.

The first four-hour run died at 233 minutes on V8's heap limit. A separate one-hour run took heap snapshots, and the first one showed 201,221 `AbortSignal`s held in a set inside Node. `AbortSignal.any()` over an `AbortSignal.timeout` keeps every signal it derives, about 160 bytes an operation in that snapshot. Projected from that one snapshot, that's about 1.2 GB over the four-hour run, which matches the crash. Deadlines now come from a plain controller, and a lint rule bans `AbortSignal.timeout`. In an offline test of 300,000 checks on a world whose checks nest far more `any()` calls than the four-hour run's, 22.6 a check with the caches off, the old code ended at 1,544.8 MiB and the fix at 14.5 MiB.

## How fast is it?

Everything below ran on my laptop, an i7-1270P with 32 GB and Docker Desktop on WSL2, never on a server. Load comes from k6 at a constant arrival rate, and a run with dropped requests is thrown out. Latency cells run at 50 checks a second. Each experiment ran in three interleaved sessions, and the tables give the medians. A row compares with the rows of its own table, from the same sessions. The same cell can read differently in another experiment's sessions, as the depth-32 walk does below at 15.0, 16.0 and 17.9 ms. The memory figures and the single unqueued denial below come from one run each, and I say so where they appear. The session records and summaries are committed under `bench/results/`. The raw samples are too big for git and stay on my disk.

**Depth.** A chain of nested groups, walk only, p50 / p99 in ms:

| world | allowed | denied | queries a check |
|---|---|---|---|
| depth-1 | 4.54 / 6.89 | 4.56 / 6.95 | 10 |
| depth-8 | 6.57 / 10.8 | 6.36 / 10.5 | 24 |
| depth-32 | 15.0 / 28.7 | 14.9 / 28.2 | 72 |

That's two queries a level and about 0.34 ms of p50 a level. I'd predicted about 10 ms at depth 32 and got 15, because I left out the floor. A depth-1 check already costs 4.5 ms and 10 queries for the document's and folder's own relations.

**The index against the walk.** The index is flat: 4.0 to 4.4 ms at p50 and 8 or 9 queries on every world. Its own sessions ran on 2026-11-20, nine days before the depth table's, and there the depth-32 walk read 16.0 / 28.2 ms against the index's 4.28 / 6.57. Postgres spent 7.2 to 7.7 CPU seconds on that cell through the index against 37.5 to 37.7 through the walk, and the CTE came in 0.3 to 0.9 ms above the index. I'd expected the index under 1 ms, and that was wrong for the same reason as above. The groups stop costing anything, but the document's own relations still need their queries. Building the index takes 89 ms for a chain of 1,500 groups. The first version replayed every tuple through the incremental path and took 21 s.

**Width.** A group with 10,000 subgroups costs no more queries than one with 10 (12 a check), but the server's CPU a check grows from 2.5 ms to 23.5 ms for a grant. A denial has to rule out every branch, and at 50 a second it wasn't sustainable: it served about 44 a second. One unqueued run at 20 a second read 35.3 ms at p50 and 40.3 ms of server CPU a check.

**Writes.** One counter row against per-tuple `xid8`, in writes a second:

| writers × tuples a write | counter row | `xid8` prototype |
|---|---|---|
| 1 × 1 | 209 | 241 |
| 16 × 1 | 213 | 2,302 |
| 64 × 1 | 185 | 3,232 |
| 64 × 100 | 97.5 | 940 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="bench/charts/writes-dark.svg">
  <img alt="Writes a second against 1 to 64 concurrent writers: the counter row stays between 185 and 231, and the xid8 prototype climbs from 241 to 3,232" src="bench/charts/writes-light.svg">
</picture>

The counter row is flat at about 210 to 230 a second from 1 to 16 writers and pays one WAL flush a write. At 64 writers it falls 20 to 28% below its best, and up to 0.161% of a run's writes time out at the 5 s deadline. The prototype reaches 13 times its single writer. These writers are closed-loop: each waits for its last write before sending the next. So their latency is service time, not what a client writing on a schedule would see. With that caveat, at 64 writers of 100 tuples the prototype's p99 was 126 ms against the counter's 3,059 ms.

I'd predicted "a few hundred to a thousand" for the counter row, and it came in at the bottom of that and below. That's the price of plain integer revisions. I think it's the right trade where checks outnumber writes by orders of magnitude, but it's a hard ceiling. The prototype measures only the write path. It has no checks, caches or zookies, so it shows the ceiling and nothing else.

**Caches and the window.** These ran on `org`, a generated company of 100,000 users, 10,000 groups, 50,000 folders and 1,000,000 documents (3,461,625 tuples), at 100 checks a second with 1% writes:

| freshness | p50 | p99 | queries a check |
|---|---|---|---|
| fully consistent | 6.49 ms | 19.1 ms | 20.5 |
| 1 s window | 6.29 ms | 18.6 ms | 20.5 |
| 5 s window | 5.64 ms | 18.1 ms | 18.9 |
| 10 s window | 5.23 ms | 17.3 ms | 18.0 |

At one write a second, a 1 s window reads like fully consistent, and only 5 and 10 s start to pay. The surprise was the answer cache: on a world this big it barely helps across requests, and it evicts over 20,000 times a cell.

Sharing in-flight work pays off when one person opens many documents in the same folder. In a cell where one user opens a folder's 200 documents at once, deduplication cut the queries a check 6.2 times and p50 from 593 ms to 112. When 2,000 different users open one document, it saved only 11% of the queries, since different users can share only the tuple reads.

A check that carries a fresh zookie pays about 1.6 ms more at p50 when 1% of checks do it, and 2.17 ms more at 10%, since its tuple lists aren't cached yet.

**Memory.** I'd estimated about 200 bytes per cache entry. One measurement said 368 per answer, 360 per empty tuple list and 202 per subject in one, so the default caps hold about 149 MB, not 60. For the demo's 256 MB container I ran the service under that limit once at each setting, with both caches overfilled. It peaked at 228 MiB at the defaults and 104 MiB with both caps at 20,000, so production runs with 20,000.

**SpiceDB.** I ran v1.57.1 on the same laptop, with the same schema file and load and with settings matched to mine. On `org` I also ran it with its own defaults. The table shows the matched settings, p50 / p99 in ms. Its rows are uncached except the two `org` ones, where both systems had their caches on and mine used the index:

| world | Keymaker, walk | Keymaker, index | SpiceDB |
|---|---|---|---|
| depth-1, allowed | 3.96 / 5.89 | 3.65 / 5.50 | 2.32 / 5.03 |
| depth-32, allowed | 17.9 / 30.1 | 3.70 / 5.48 | 20.1 / 27.4 |
| width-1000, denied | 12.2 / 17.1 | 3.56 / 5.37 | 7.40 / 11.0 |
| members-100000, allowed | 4.95 / 7.02 | 3.85 / 5.84 | 11.8 / 15.2 |
| `org`, 1 s window | | 6.85 / 20.1 | 5.75 / 12.7 |
| `org`, hot document | | 600 / 685 | 996 / 1,285 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="bench/charts/depth-dark.svg">
  <img alt="Uncached check p50 against groups in the chain at depths 1, 8 and 32: my walk rises from 3.96 to 17.9 ms, my index stays at 3.65 to 3.70 ms, and SpiceDB rises from 2.32 to 20.1 ms" src="bench/charts/depth-light.svg">
</picture>

Over the 12 uncached rows I measured, SpiceDB's p50 beat my walk in 8 and my index in 4. It answers first on shallow worlds, and it held at least 3,200 checks a second on depth-1 against my 400. Depth costs its walk about what it costs mine, and from depth-8 on the index beats both. It also beat SpiceDB on the 100,000-member group, where SpiceDB was the slowest arm. On `org` SpiceDB was faster in every plain cell, by 0.7 to 2.2 ms at p50. It spent about four times my server's CPU a check and about three times the Postgres CPU there, and both systems topped out at 200 a second, so the extra CPU didn't buy more throughput. Mine was faster on both hot cells, but there SpiceDB was waiting on its read pool, which I'd matched to my 10 connections: 99.9% of its acquires waited on the hot document and 97% on the hot folder.

Part of every row is runtime: Go on all 12 cores against one Node event loop. That's not noise to subtract. It's the trade I made when I picked TypeScript, though these runs don't separate its share from the rest. Before running anything I wrote down that I wouldn't be surprised if SpiceDB was faster on every row. It wasn't. It won the shallow worlds and the plain `org` cells, and the index won wherever groups are deep or wide.

## The demo

The demo is a small company in a sandbox per visitor: Alice, Bob, Charlie and Dana, the groups `eng`, `eng-backend` inside it and `contractors`, two folders and a few documents. Nobody signs in, and the sandbox belongs to an anonymous cookie.

A visitor can act as any of the four people and see what's shared with them. Opening a document shows the walk behind the answer, with each step, where it came from and how long it took. Editors can share and revoke, with "who can view, and why" spelled out from Expand. Anyone can make groups, and cycles are allowed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/walk-dark.png">
  <img alt="The walk that let Bob view the roadmap document, each step with where its answer came from and how long it took, down to the group index answering for eng" src="docs/screenshots/walk-light.png">
</picture>

The race page plays the new enemy problem. One lane checks with the version's zookie and is denied. The other checks at the snapshot just before the revoke, the way a cache 2 seconds behind would, and shows the secret.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/race-dark.png">
  <img alt="The race page after a play: with the protection on, the check at the version's zookie answers after the revoke and denies Bob, and with it off, the check at the revision just before the revoke shows him the secret" src="docs/screenshots/race-light.png">
</picture>

It's a Next.js app in front of the service, and the browser never talks to the service, which sits on a private network behind a service token. Each sandbox is capped at 30 groups, 100 nestings and 20 versions a document. It lives 2 hours idle or 24 at most. Opens, writes, plays and page loads are rate limited. I checked every page and state in a real browser at phone and desktop width in both themes. All 132 screenshots passed the automatic overflow, contrast and console checks, and looking at each one by eye confirmed the five things I already knew about and found six more, from notices flush under their buttons to a 404 page with no way back.

What the demo can't show:

- speed at scale, since one small sandbox on a shared server gives real times but no benchmark
- a real race, since the demo plays it in order while the proof runs real interleavings
- the planted bugs
- everyday staleness
- garbage collection and restores
- deep and wide groups
- real sign-in

For production there's a compose override with no published ports and secrets from a mode-600 `.env`, and a daily `pg_dump` of both schemas. A restore opens a new epoch above every one it has seen, and a restore check compares a fresh dump's restore with the live database: the head, the live tuple count and an MD5 over the live tuples. `deploy.sh` builds, backs up, starts, health-checks and rolls back. It restores the pre-deploy dump only when the failed release added a migration the old release can't run with.

## Running it

You need Docker and Node 24 (pnpm comes through corepack).

```bash
corepack enable
pnpm install
docker compose up -d --build   # Postgres on 127.0.0.1:5460, the service on 127.0.0.1:3160

pnpm test                      # unit tests
pnpm test:db                   # tests against the compose Postgres
pnpm test:harness              # the proof: a clean run and a catch of every planted bug
sh tools/ci.sh                 # every check, the images and the backup test in clean containers
```

The demo, against the compose service:

```bash
DATABASE_URL=postgresql://keymaker:keymaker@127.0.0.1:5460/keymaker \
KEYMAKER_URL=http://127.0.0.1:3160 \
KEYMAKER_SERVICE_TOKEN=dev-only-service-token-not-a-secret \
pnpm --filter @keymaker/web dev   # http://127.0.0.1:3161
```

The service needs `DATABASE_URL` and a `SERVICE_TOKEN` of at least 32 characters. Its other settings:

- `PORT` (3160)
- `DATABASE_POOL_SIZE` (10)
- `GROUP_MODE` (`index`, `walk` or `cte`, `index` by default)
- `CHECK_CACHES` and `CHECK_DEDUP` (`on` or `off`)
- `ANSWER_CACHE_ENTRIES` (100,000) and `SHARED_READ_CACHE_SUBJECTS` (200,000), both 20,000 in production
- `QUANTUM_MS` (the window, 1,000)
- `GC_WINDOW_MS` (an hour) and `GC_SWEEP_MS` (a minute)
- `INDEX_FULL_READ_TIMEOUT_MS` (a minute)
- `SCHEMA_FILE`

The benchmarks run through `pnpm bench:once` for one cell and `pnpm bench:session` for a whole experiment.

## API

Every call except `/health` takes a `Bearer` service token. The `POST` calls take a JSON body, and objects, subjects and tuples travel as strings in the notation above.

```bash
curl -s localhost:3160/v1/write -H 'authorization: Bearer dev-only-service-token-not-a-secret' \
  -H 'content-type: application/json' -d '{"updates":[{"op":"touch","tuple":"document:roadmap#viewer@user:bob"}]}'
# {"writtenAt":"AQAAAAEAAAAAAAAAAQ"}

curl -s localhost:3160/v1/check -H 'authorization: Bearer dev-only-service-token-not-a-secret' \
  -H 'content-type: application/json' \
  -d '{"resource":"document:roadmap","permission":"view","subject":"user:bob","consistency":{"mode":"at_least_as_fresh","zookie":"AQAAAAEAAAAAAAAAAQ"}}'
# {"allowed":true,"checkedAt":"AQAAAAEAAAAAAAAAAQ"}
```

The check carries the write's `writtenAt` as its zookie, which is what makes it see the write. These are the answers on a fresh database. On one that already holds writes, the demo's for example, the write returns a later zookie, and the check needs that one.

| | |
|---|---|
| `POST /v1/check` | `{ resource, permission, subject, consistency?, trace? }`, the answer and the snapshot it was taken at, with the walk if `trace` is set |
| `POST /v1/write` | `{ updates, preconditions? }`, atomic, up to 1,000 `create`, `touch` or `delete` updates, preconditions `must_exist` and `must_not_exist` |
| `POST /v1/read` | `{ filter, consistency?, cursor?, limit? }`, tuples matching a filter, paged at one snapshot |
| `POST /v1/expand` | `{ resource, permission, consistency? }`, the whole tree that answers a check, up to 1,000 nodes |
| `POST /v1/lookup-resources` | `{ resourceType, permission, subject, consistency?, cursor?, limit? }`, which objects a subject can reach |
| `GET /v1/watch?after=&waitMs=` | no body, the changes after a zookie in whole revisions, long-polled up to 30 s |
| `GET /health` | no token, liveness |

Errors come back as `{ code, message }` with one HTTP status per code. `revision_from_future` is for a zookie from a history this database doesn't have, `revision_expired` for one older than garbage collection keeps, and `depth_exceeded` for a walk past 64 levels.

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

There's one region and one Postgres primary, so no replicas, no distributed cache and no dispatch between processes. There are no caveats or attributes, no wildcards, no schema changes through the API, and no LookupSubjects or bulk check. The worlds are generated, and every number comes from one laptop.

Next, roughly in order:

- Try named prepared statements, since planning takes 0.13 to 0.25 ms a statement.
- Give `org` a bigger pool or fewer queries a check, to move its 200-a-second ceiling.
- Put a single writer in front of the counter row if writes ever need it.
- Add OpenFGA next to SpiceDB in the comparison.
