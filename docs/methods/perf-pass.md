# Silo performance measurements

## Repeating the cloud benchmark

Use one disposable Linux VM for all revisions. Install the locked dependencies
with Node 24 and pnpm in each checkout. Run PostgreSQL with pgvector on loopback.
Use a fresh database named `silo_perf_*`. The seed checks the database name and
refuses a library that contains links, tags, or feeds.

Run the harness from the checkout that contains the latest migrations. Set
`MAIN`, `INHERITED` and `FINAL` to the three checkout directories and `PERF_DB`
to the disposable database URL. On the cloud VM:

```sh
cd "$FINAL"
~/bin/heavy node scripts/perf/bench.mjs seed \
  --checkout "$FINAL" --database-url "$PERF_DB" --rows 16000 --create
~/bin/heavy node scripts/perf/bench.mjs run \
  --checkout "main=$MAIN" --checkout "inherited=$INHERITED" --checkout "final=$FINAL" \
  --database-url "$PERF_DB" --rounds 6 --reps 2 --out /tmp/silo-perf.json
```

The fixture has a fixed seed, variable-length article bodies, trash, and tags
that also match text queries. Each checkout gets one warm-up pass. Six rounds
rotate the three checkouts so each runs first, second and third twice. Each pass
starts a fresh process, warms every workload, then times two repetitions.
The driver checks fixture counts, result bodies and the library fingerprint.
It ignores key order only in the `bySource` count map. Lists, cursors, search
ranks, snippets and Reader results must match across revisions.

The API cases use in-process HTTP requests. MCP uses loopback HTTP. Reader uses
local HTML. Compare medians and ranges across the six rounds. The serving and
Reader totals use the fixed weights in `scripts/perf/workloads.mjs`. These
weights describe the synthetic workload. Production traffic can have a different mix.
Raw timings, weights, output hashes, runtime and commit IDs are in the JSON file.

To measure Reader extraction alone, use the same database and four Reader workloads.
This command compares the previous PR head with its replacement. Each checkout
gets seven timed repetitions per workload in each of six alternating rounds.
The burst workload starts four medium articles at once.

```sh
~/bin/heavy node scripts/perf/bench.mjs run \
  --checkout "before=$PREVIOUS" --checkout "after=$FINAL" --database-url "$PERF_DB" \
  --only '^reader[.]' --rounds 6 --reps 7 --out /tmp/silo-reader.json
```

To time real articles, download the nine public HTML files once. The driver checks
their SHA-256 digests before timing and uses each article's original URL for
relative links. This run gives each document equal weight.

```sh
mkdir -p /tmp/silo-public-pages
jq -r '.[] | [.id, .url] | @tsv' scripts/perf/public-pages.json |
  while read -r id url; do
    curl --fail --location --silent --show-error "$url" -o "/tmp/silo-public-pages/$id.html" || exit 1
  done
~/bin/heavy node scripts/perf/bench.mjs run \
  --checkout "before=$PREVIOUS" --checkout "after=$FINAL" --database-url "$PERF_DB" \
  --public-pages /tmp/silo-public-pages --rounds 6 --reps 5 --out /tmp/silo-public-reader.json
```

To separate Reader CPU time from VM scheduling delays, run the two production
worker threads in adjacent pairs on each page. This command records both wall
time and worker CPU, rotates page order, and checks the full output on every
extraction. It does not need a database.

```sh
~/bin/heavy node scripts/perf/reader-cpu.mjs --before "$PREVIOUS" --after "$FINAL" \
  --public-pages /tmp/silo-public-pages --rounds 8 --reps 3 --out /tmp/silo-reader-cpu.json
```

Run the Librarian and MCP comparisons from the harness checkout with the same
seeded `PERF_DB`. Each command warms up both revisions, then alternates which
one runs first over six paired rounds. Librarian uses `psql` to create and drop
a fresh database for each pass on the same Postgres server.

```sh
~/bin/heavy node scripts/perf/bench.mjs librarian \
  --checkout "before=$PREVIOUS" --checkout "after=$FINAL" --database-url "$PERF_DB" \
  --rounds 6 --reps 5 --out /tmp/silo-chat-comparison.json
~/bin/heavy node scripts/perf/bench.mjs mcp-discovery \
  --checkout "before=$PREVIOUS" --checkout "after=$FINAL" --database-url "$PERF_DB" \
  --rounds 6 --reps 40 --out /tmp/silo-mcp-comparison.json
```

Librarian sends two follow-ups through the API per sample and measures Silo's
work through a completed stream with an offline Anthropic response. Provider
latency, billed tokens and cache hits require a live provider. MCP sends JSON-RPC
calls over loopback and counts SQL and settings reads. The `clean_url` control
must read the settings on each request.

The commands require matching Librarian request, prompt prefix and tool hashes
and request byte counts, or matching MCP response hashes, byte counts and content
types across both revisions, including warm-up. The JSON reports include every
pass and the paired p50 comparison.

For the browser control, build `@silo/web` in each checkout and install the
baseline checkout's pinned Chromium with
`pnpm --filter @silo/worker exec playwright-core install chromium`. Then run:

```sh
~/bin/heavy packages/app/node_modules/.bin/tsx scripts/perf/web.mjs \
  --checkout "main=$MAIN" --checkout "inherited=$INHERITED" --checkout "final=$FINAL" \
  --rounds 6 --out /tmp/silo-web.json
```

Chromium opens a fresh context for each bundle. A loopback server supplies
50 fixed links and one saved article. The checks measure compressed JavaScript
bytes, time from navigation to the first visible row, and time from clicking
that row to seeing its saved paragraph. The network profile adds 40 ms of
latency and caps downloads at 10 Mbit/s. CPU throttling is 2x. Browser results
are reported separately from server timings.

## December 2026 comparison

The three revisions are main at `518aaf0b`, the inherited PR merged with
that main at `175f7c03`, and the new application changes at `b515667b`.
The final harness is `a2851a49`. The VM had four AMD EPYC vCPUs and about
8 GB of RAM. It ran Node 24.22.1 and PostgreSQL 18 with pgvector.

On the 16,000-link fixture, a 100-result search for `marblethorn` read
1,458,634 bytes from PostgreSQL on the inherited PR and 931,334 bytes after
removing the unused article body from the result projection. PostgreSQL
still computes the excerpt. For `ambervale`, the candidate probe's plain
index scan touched 49,657 shared blocks. Its bitmap plan touched 1,291.
Both planner settings last only for that probe's transaction.

A newest-first query for `thistlewick` used to sort 4,796 matches to return
101 rows. The first page can now stop at the date index. For later pages the
query applies the offset to IDs before reading article data. Filtering and
aggregating facets in one statement also keeps the source and tag counts on
the same database snapshot. [Timing results and raw samples for PR #145](https://github.com/amitray007/silo/pull/145).

## November 2026 measurements

The original pass covered the database, capture, API, MCP and web. Its raw scripts and results were kept in session scratch space.

## Binding constraints for every unit

- **No visual or behavioral change.** Same pixels, same API shapes, same MCP
  output text, same extraction output. Web units prove it with Playwright
  screenshot diffs (before vs after) of home, reader, search, settings.
- Each unit ships with a before/after number from the same bench script.
- Gate: `pnpm turbo run check-types test` + `pnpm quality`, green.
- Rules in `docs/rules/` apply (architecture boundary, testing, web-react).
- Add or update tests for every behavior-bearing change (cache TTLs,
  throttles, early exits).

## Baseline (before)

| area | metric | before |
|---|---|---|
| API | cached favicon, c=20, DB-token auth | 403 rps (4475 without the auth UPDATE) |
| API | `/api/links` bytes, no compression | 18.7 KB (5.0 KB gzip) |
| API | list query rows pulled for 21 results | 147 KB text + 116 KB tsvector |
| API | snippet whitespace regex | 2.28 ms per page, ~10% of API CPU |
| MCP | `tools/list` | 43 ms p50, 186 KB, server rebuilt per request |
| Web | entry JS over the wire | 771 KB raw (241 KB gzip) |
| Web | throttled cold load, home FCP | 6.5 s (3.1 s with gzip) |
| Web | open reader with 2k rows | 23.6k component renders |
| Web | `/api/settings` calls for 102 list pages | 102 |
| Capture | HN 350 comments, box spacing | 2585 ms, page ends `partial` |
| Capture | idle pickup latency | 818 ms p50 (2 s poll) |
| Capture | reader thread cold start after timeout | 1.7 to 2.9 s |

## Units

### U1 capture quick wins (`packages/worker`)
- `extract/box-spacing.ts`: hoist `document.createTextNode` (bound) out of the
  mutating loop; jsdom named-property lookup rescans the document per call.
  Audit `rich-blocks.ts` and other mutating loops for the same
  `ownerDocument.create*` pattern.
- `extract/challenge-page.ts`: check the vendor selector first, stop the text
  walk once text passes the 5000-char threshold.
- `extract/extract.ts`: run metascraper concurrently with the reader thread when
  the thread does not need its output (non-YouTube).
- `worker.ts`: `pollingIntervalSeconds: 0.5`.
- `extract/reader-worker.ts`: prewarm the thread at worker start; after a
  timeout terminate, respawn in the background instead of on the next job.

### U2 HTTP layer (`packages/api`, `packages/core/src/auth`)
- `hono/compress` for `/api/*` JSON and the SPA static files. Skip images, SSE
  and already-compressed types.
- Static: `Cache-Control: public, max-age=31536000, immutable` for hashed
  `/assets/*`, `no-cache` for the HTML shell.
- Favicon 404 miss: send a `Cache-Control` so the browser stops re-asking.
- DB-token auth: throttle the `last_used_at` UPDATE (only when older than 60 s),
  and a short in-process validation cache that a revoke clears immediately.
- preview-image: negative cache for misses, coalesce in-flight fetches, slim
  select instead of `getById`.

### U3 web data and render (`packages/web`)
- TanStack Query: sane global `staleTime`, settings `staleTime: Infinity`
  (invalidated on save), stop per-row `useSettings` refetches, avoid refetching
  every infinite-list page on window focus while keeping the top fresh.
- Reader selection: rows get a `selected` boolean through a selector, memoize
  `LinkRow`. Target: opening the reader re-renders O(1) rows.
- Command palette state lives in the palette, not `AppFrame`.
- Favicon `<img loading="lazy">` in `Chip`.

## Owner decisions (2026-11-02)

- Search keeps today's exact ranking. No change in result order.
- MCP access cache: up to 2 s lag across processes is fine.
- Web: list virtualization, scoped hover CSS and lazy panes are approved. Mermaid
  keeps elk; only invisible loading optimizations there.
- Capture: RAM is plentiful (>= 2 GB). Reader thread pool up to 3 plus a
  size-scaled timeout.
- U3 focus refresh stays a full refetch (no functional change).

### Later units (planned after U1 to U3 land)
- U4 list/search query path: slim list projection (no `search_vector`, bounded
  text), snippet slice before regex, indexes and search rewrite from the DB
  bench, streamed export.
- U5 MCP: build tool definitions once, memoize `tools/list`, cache `mcpAccess`.
- U6 web code splitting (reader pane, settings, palette) with idle prefetch so
  first open does not flash; lazy highlight text map.
- U7 reader thread pool and size-scaled timeout with plain-text fallback.

## Integrated with main's perf PR (amitray007/silo#130), 2026-11-02

Main shipped overlapping work (docs/methods/perf-indexes.md). Main wins where
both did the same thing; ours stays only where it adds on top.

- Dropped (main has it): compression middleware, static asset/shell caching,
  migration 0031 list-path indexes (main's 0031 covers the library order,
  counts and highlights indexes), `getPreviewImageTarget` (main's
  `getPreviewImageFields`), palette recents and per-row settings refetch.
- Kept (additive): U1 capture quick wins, U5 MCP prebuilt tools, U7 Reader
  pool + scaled deadline, token `last_used_at` throttle, preview-image miss
  cache + coalescing (on main's route + ETag), favicon miss Cache-Control,
  U4a slim list projection + bounded snippet + tag filter by id.
- Not re-added until measured on the new base: `links(id)` and
  `links(source_kind)` partial indexes.

### Head-to-head, main (fd60dc1) vs main + ours (fa5229d), 100k links

| change | main | ours |
|---|---|---|
| DB-token auth, `/api/settings` c=20 | 1404 rps | 1812 rps |
| preview-image miss, c=20 p95 | 2020 ms | 5 ms |
| MCP initialize / tools/list, c=1 | 167 / 34 rps | 846 / 208 rps |
| MCP list_links tag, c=20 | 55 rps | 224 rps |
| list home / rare tag / two tags, c=1 p50 | 16.5 / 137 / 301 ms | 6.9 / 12.1 / 11.7 ms |
| capture burst N=50, all fixtures | 0.61/s, 5 partial | 1.70/s, 0 partial |
| worker peak RSS | 913 MB | 1823 MB |

Main's own wins (search, getByIds, tag counts, sidebar counts) unchanged.
Neutral: countLinks bySource (plan identical, order now fixed) and single-page
extraction speed (geo-mean 1.02). Nothing dropped.

Found: `/api/links/search` with a term in ~1% of links takes 6.8 s at 100k on
both builds while core `search()` takes 190 ms. Goes into the search unit.

## U4b-1 search candidate cutoff (`packages/core/src/links/search-candidates.ts`)

Problem: `librarySearchSource` takes the indexed candidate path only when a term
has fewer than 512 candidates. Above that, `search()` and `countLinks({query})`
filter the whole library row by row: the WHERE is an OR with a correlated tag
subquery, so every live row's `search_vector` is detoasted (2.3 GB read at 100k)
and JIT compiles for ~1 s. A term in 1% of 100k links took 4.5 s over HTTP.

Change (only `librarySearchSource`; WHERE, rank, snippet, ORDER BY and cursor
untouched):
- Full scan only when candidates reach `greatest(512, 0.5 * pg_class.reltuples)`
  for `links`. Never-analyzed table (`reltuples = -1`) keeps today's 512.
- The probe returns one boolean (`count(*) >= n` over the candidate union with
  `limit n`), not up to n ids.
- The probe runs in a transaction with `SET LOCAL enable_seqscan = off`, so a
  broad term reads the GIN index instead of seq-scanning every `search_vector`.

Measured on the 100k prototype (HTTP, c=1 median): 1% term 4493 -> 172 ms,
10% 5604 -> 1122 ms, count_only 3681 -> 23 ms, `tag=Api` 1435 -> 129 ms. An 85%
term is unchanged (~8.8 s). Known small cost: a rare tag plus a broad term,
28 -> 51 ms. Identity: full API JSON for 574 pages and counts (48 queries x 3
sorts x tag/no tag x 2 pages, limits 7 and 100, 36 countLinks cases) hashes the
same before and after.

Out of scope: near-stopword terms stay ~9 s; fixing them needs a stored tag
tsvector (schema change).

### U4b-2 search cutoff follow-up (two measured regressions)

The head-to-head at aa5f88d found two costs from U4b-1, both on already-cheap queries:
- No-match / rare-term search: ~0.88x throughput at c=20 (core 5.2 -> 7.0 ms),
  from the transaction (BEGIN, SET LOCAL, probe, COMMIT) on every probe.
- Rare tag plus a term (`&tag=Topic-93`): 31 -> 55 ms at c=1, ~1.85x at c=20. The
  old full-scan plan started from the tag; the candidate path cannot.

Fix, still only choosing between the same two plans (output unchanged):
- Two-stage probe. Stage 1 is the old cheap probe (candidates `limit 512`, no
  transaction, one round trip, returns a count). Under 512: candidate path,
  exactly as before U4b-1. Only at 512+ does stage 2 run the share-based probe in
  the seqscan-off transaction.
- A search or `countLinks` scoped by a selective tag (rarest `tag`/`tags` entry
  has <= `SELECTIVE_TAG_MAX_LINKS` links, the list path's existing rule) keeps
  the pre-U4b-1 rule: stage 1 only, so 512+ candidates fall back to the scan that
  starts from the tag.
