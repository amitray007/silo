// One process per checkout and mode, started by bench.mjs under that checkout's own tsx. Imports
// the checkout's runtime by absolute path, so workspace dependencies resolve from the checkout.
// Modes: migrate | seed | verify | bench. Writes a JSON result to --result.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  buildRow,
  emptyExpected,
  FIXTURE_VERSION,
  readerPage,
  tagCatalog,
  tally,
} from './fixtures.mjs';
import publicPages from './public-pages.json' with { type: 'json' };
import { adminUrl, assertDisposableUrl } from './safety.mjs';
import { buildWorkloads } from './workloads.mjs';

const MCP_TOKEN = 'silo-perf-token';
const API_TOKEN = 'silo-perf-api-token'; // synthetic env token for the REST auth gate
const BATCH = 200;
const { positionals, values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    checkout: { type: 'string' },
    result: { type: 'string' },
    rows: { type: 'string', default: '16000' },
    reps: { type: 'string', default: '3' },
    only: { type: 'string' },
    'public-pages': { type: 'string' },
    create: { type: 'boolean', default: false },
  },
});
const root = realpathSync(opts.checkout);
const load = (relative) => import(pathToFileURL(join(root, relative)).href);
const database = assertDisposableUrl(process.env.DATABASE_URL ?? '');
const digest = (parts) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

async function createDatabaseIfMissing() {
  const requirePg = createRequire(join(root, 'packages/db/package.json'));
  const pg = await import(pathToFileURL(requirePg.resolve('pg')).href);
  const client = new (pg.default ?? pg).Client({
    connectionString: adminUrl(process.env.DATABASE_URL),
  });
  await client.connect();
  try {
    const found = await client.query('select 1 from pg_database where datname = $1', [
      database.name,
    ]);
    if (found.rowCount === 0) await client.query(`create database ${database.name}`);
  } finally {
    await client.end();
  }
}

async function openPool() {
  const { pool } = await load('packages/db/src/client.ts');
  const { rows } = await pool.query('select current_database() as name');
  if (rows[0].name !== database.name)
    throw new Error(`connected to ${rows[0].name}, not ${database.name}`);
  return pool;
}

async function migrate() {
  const { runMigrations } = await load('packages/db/src/migrate.ts');
  const pool = await openPool();
  const { db } = await load('packages/db/src/client.ts');
  await requireEmptyLibrary(pool);
  await runMigrations(db, pool, join(root, 'packages/db/drizzle'));
  return { migrated: true };
}

async function fingerprint(pool) {
  const { rows } = await pool.query(`select
    (select count(*) from links) as links, (select count(*) from tags) as tags,
    (select count(*) from link_tags) as link_tags,
    (select md5(coalesce(string_agg(id::text || '|' || coalesce(title, '') || '|'
      || md5(coalesce(extracted_text, '')) || '|' || coalesce(deleted_at::text, '') || '|'
      || created_at::text, ',' order by id), '')) from links) as links_md5,
    (select md5(coalesce(string_agg(id::text || name, ',' order by id), '')) from tags) as tags_md5,
    (select md5(coalesce(string_agg(link_id::text || tag_id::text, ',' order by link_id, tag_id), ''))
      from link_tags) as link_tags_md5`);
  return rows[0];
}

const LINK_COLUMNS = [
  ['id', 'uuid'],
  ['url', 'text'],
  ['canonical_url', 'text'],
  ['title', 'text'],
  ['description', 'text'],
  ['image_url', 'text'],
  ['site_name', 'text'],
  ['extracted_text', 'text'],
  ['source_kind', 'text'],
  ['source_data', 'text', 'jsonb'],
  ['capture_status', 'text', 'capture_status'],
  ['notes', 'text'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
  ['deleted_at', 'timestamptz'],
];
const columnNames = LINK_COLUMNS.map(([name]) => name).join(', ');
const INSERT_LINKS = `insert into links (${columnNames})
  select ${LINK_COLUMNS.map(([name, , cast]) => (cast ? `${name}::${cast}` : name)).join(', ')}
  from unnest(${LINK_COLUMNS.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ')})
    as t(${columnNames})`;

async function insertBatch(pool, built) {
  await pool.query(
    INSERT_LINKS,
    LINK_COLUMNS.map(([name]) => built.map(({ row }) => row[name])),
  );
  const pairs = built.flatMap(({ row, tagIds }) => tagIds.map((tagId) => [row.id, tagId]));
  await pool.query(
    'insert into link_tags (link_id, tag_id) select * from unnest($1::uuid[], $2::uuid[])',
    [pairs.map(([linkId]) => linkId), pairs.map(([, tagId]) => tagId)],
  );
}

async function requireEmptyLibrary(connection) {
  // A fresh or partially migrated database may have only some of these tables.
  for (const table of ['links', 'tags', 'feeds']) {
    const { rows } = await connection.query('select to_regclass($1) as name', [table]);
    if (!rows[0].name) continue;
    const found = await connection.query(`select 1 from ${table} limit 1`);
    if (found.rowCount) throw new Error(`library is not empty (${table} contains data)`);
  }
}

async function seedLibrary(client, rows) {
  await client.query('lock table links, tags, feeds, link_tags in share row exclusive mode');
  await requireEmptyLibrary(client);
  await client.query('create schema perf_bench');
  await client.query('create table perf_bench.manifest (id int primary key, body jsonb not null)');
  const tags = tagCatalog();
  await client.query(
    'insert into tags (id, name, normalized_key) select * from unnest($1::uuid[], $2::text[], $3::text[])',
    [tags.map((tag) => tag.id), tags.map((tag) => tag.name), tags.map((tag) => tag.key)],
  );
  const expected = emptyExpected();
  for (let start = 0; start < rows; start += BATCH) {
    const built = Array.from({ length: Math.min(BATCH, rows - start) }, (_, k) =>
      buildRow(start + k),
    );
    await insertBatch(client, built);
    for (const { plan } of built) tally(expected, plan);
    if ((start / BATCH) % 10 === 0) console.log(`seeded ${start + built.length}/${rows}`);
  }
  const manifest = {
    version: FIXTURE_VERSION,
    rows,
    expected,
    fingerprint: await fingerprint(client),
  };
  await client.query('insert into perf_bench.manifest values (1, $1)', [JSON.stringify(manifest)]);
  return manifest;
}

async function seed() {
  const rows = Number(opts.rows);
  if (!Number.isInteger(rows) || rows < 1000 || rows > 50_000)
    throw new Error('--rows must be 1000-50000');
  const pool = await openPool();
  try {
    const client = await pool.connect();
    let manifest;
    try {
      await client.query('begin');
      manifest = await seedLibrary(client, rows);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    await pool.query('vacuum (analyze) links, tags, link_tags');
    return manifest;
  } finally {
    await pool.end();
  }
}

async function readManifest(pool) {
  const found = await pool.query("select to_regclass('perf_bench.manifest') as name");
  if (!found.rows[0].name) throw new Error('database is not seeded (run the seed command first)');
  const { rows } = await pool.query('select body from perf_bench.manifest where id = 1');
  const manifest = rows[0]?.body;
  if (manifest?.version !== FIXTURE_VERSION)
    throw new Error('fixture version differs; reseed a fresh database');
  return manifest;
}

async function verify() {
  const pool = await openPool();
  const manifest = await readManifest(pool);
  const applied = await pool.query('select count(*) as n from drizzle.__drizzle_migrations');
  const result = {
    manifest,
    fingerprint: await fingerprint(pool),
    migrationsApplied: Number(applied.rows[0].n),
  };
  await pool.end();
  return result;
}

const lazy = (create) => {
  let value;
  return () => {
    value ??= create();
    return value;
  };
};

function createServices() {
  const closers = [];
  process.env.SILO_API_TOKEN = API_TOKEN; // gate on; every REST request sends a bearer
  const app = lazy(async () => (await load('packages/api/src/index.ts')).createApp());
  const mcp = lazy(async () => {
    const { startMcpHttpServer } = await load('packages/app/src/mcp-http.ts');
    const server = startMcpHttpServer({ port: 0, token: MCP_TOKEN });
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, 'listening');
    return { url: `http://127.0.0.1:${server.address().port}/mcp` };
  });
  const readerModule = lazy(async () => {
    const module = await load('packages/worker/src/extract/reader-worker.ts');
    closers.push(() => module.closeReaderPool?.());
    return module;
  });
  // Temporary DB credential. The first use proves the gate is closed to anonymous callers and
  // that this token (not the env token) is what opens it; close() revokes it.
  const dbToken = lazy(async () => {
    const core = await load('packages/core/src/index.ts');
    const created = await core.generateAccessToken('silo-perf-fixture');
    closers.push(() => core.revokeAccessToken(created.id));
    const gate = await (await app()).request('/api/settings');
    if (gate.status !== 401) throw new Error(`auth gate is not closed (HTTP ${gate.status})`);
    const through = await (await app()).request('/api/settings', {
      headers: { authorization: `Bearer ${created.token}` },
    });
    if (through.status !== 200)
      throw new Error(`DB token rejected by gate (HTTP ${through.status})`);
    return created.token;
  });
  const pages = new Map();
  const page = (size) => {
    if (!pages.has(size)) pages.set(size, readerPage(size));
    return pages.get(size);
  };
  return {
    app,
    mcp,
    readerModule,
    dbToken,
    page,
    close: () => Promise.all(closers.map((fn) => fn())),
  };
}

async function runApi(services, workload) {
  const app = await services.app();
  const token = workload.credential === 'db' ? await services.dbToken() : API_TOKEN;
  const headers = { authorization: `Bearer ${token}` };
  const get = async (path) => {
    const response = await app.request(path, { headers });
    const text = await response.text();
    if (response.status !== 200)
      throw new Error(`${path} -> HTTP ${response.status}: ${text.slice(0, 200)}`);
    // Only status, content type and body count as output; date, etag and similar are transport.
    return `${response.status} ${response.headers.get('content-type')}\n${text}`;
  };
  const texts = [];
  const values = [];
  for (const step of workload.paths) {
    const path = typeof step === 'function' ? step(values.at(-1)) : step;
    // Promise.all keeps result order equal to request order.
    const batch = await Promise.all(
      Array.from({ length: workload.concurrent ?? 1 }, () => get(path)),
    );
    for (const text of batch) {
      texts.push(text);
      values.push(JSON.parse(text.slice(text.indexOf('\n') + 1)));
    }
  }
  return { texts, values };
}

function parseRpc(text) {
  const data = text.split('\n').filter((line) => line.startsWith('data:'));
  return JSON.parse(data.length > 0 ? data.at(-1).slice(5) : text);
}

async function runMcp(services, workload) {
  const { url } = await services.mcp();
  const headers = {
    authorization: `Bearer ${MCP_TOKEN}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const texts = [];
  const values = [];
  for (const [index, rpc] of workload.rpcs.entries()) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: index + 1, ...rpc });
    const response = await fetch(url, { method: 'POST', headers, body });
    const text = await response.text();
    if (response.status !== 200)
      throw new Error(`${rpc.method} -> HTTP ${response.status}: ${text.slice(0, 200)}`);
    texts.push(`${response.status} ${response.headers.get('content-type')}\n${text}`);
    values.push(parseRpc(text));
  }
  return { texts, values };
}

async function runReader(services, workload) {
  const { extractPage } = await services.readerModule();
  if (!extractPage) throw new Error('reader-worker has no extractPage export');
  const { html, url } = workload.page ?? services.page(workload.size);
  const results = await Promise.all(
    Array.from({ length: workload.burst ?? 1 }, () => extractPage(html, url)),
  );
  for (const result of results)
    if (!result.text || !result.reader)
      throw new Error(`${workload.id}: reader returned no content`);
  const texts = results.map((result) => JSON.stringify(result));
  if (new Set(texts).size !== 1) throw new Error(`${workload.id}: burst results differ`);
  return { texts, values: results };
}

const RUNNERS = { api: runApi, mcp: runMcp, reader: runReader };

// Older checkouts emit source groups in PostgreSQL's hash-aggregate order. The count map
// has no key-order contract. All other fields, ordered tag arrays and response headers stay in the hash.
function outputHash(workload, { texts, values }) {
  if (workload.group !== 'count') return digest(texts);
  return digest(
    texts.map((text, i) => {
      const value = values[i];
      const bySource = Object.fromEntries(
        Object.keys(value.bySource)
          .sort()
          .map((key) => [key, value.bySource[key]]),
      );
      return text.slice(0, text.indexOf('\n') + 1) + JSON.stringify({ ...value, bySource });
    }),
  );
}

async function measure(services, workload, reps) {
  const run = RUNNERS[workload.kind];
  const warm = await run(services, workload);
  const problem = workload.check?.(warm.values);
  if (problem) throw new Error(`${workload.id}: ${problem}`);
  const hash = outputHash(workload, warm);
  const times = [];
  for (let n = 0; n < Math.min(reps, workload.maxReps ?? reps); n++) {
    const started = performance.now();
    const again = await run(services, workload);
    times.push(Number((performance.now() - started).toFixed(3)));
    if (outputHash(workload, again) !== hash)
      throw new Error(`${workload.id}: output changed between repetitions`);
  }
  return {
    id: workload.id,
    group: workload.group,
    weight: workload.weight,
    hash,
    reps: times,
  };
}

function publicReaderWorkloads(directory) {
  return publicPages.map(({ id, url, sha256 }) => {
    const path = join(directory, `${id}.html`);
    const bytes = readFileSync(path);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw new Error(`Public Reader input differs from its recorded digest: ${path}`);
    return {
      id: `public.${id}`,
      kind: 'reader',
      group: 'reader',
      weight: 1,
      page: { html: bytes.toString('utf8'), url },
    };
  });
}

async function bench() {
  const pool = await openPool();
  const manifest = await readManifest(pool);
  const count = await pool.query('select count(*) as n from links');
  if (Number(count.rows[0].n) !== manifest.rows)
    throw new Error('links row count differs from the manifest');
  const only = opts.only ? new RegExp(opts.only) : undefined;
  const { encodeSearchCursor } = await load('packages/core/src/links/pagination.ts');
  const cases = opts['public-pages']
    ? publicReaderWorkloads(opts['public-pages'])
    : buildWorkloads(manifest.expected, encodeSearchCursor);
  const workloads = cases.filter((w) => !only || only.test(w.id));
  const services = createServices();
  const results = [];
  try {
    for (const workload of workloads)
      results.push(await measure(services, workload, Number(opts.reps)));
  } finally {
    await services.close();
    await pool.end();
  }
  return { node: process.version, workloads: results };
}

const MODES = { migrate, seed, verify, bench };

try {
  if (opts.create) await createDatabaseIfMissing();
  const result = await MODES[positionals[0]]();
  writeFileSync(opts.result, JSON.stringify(result));
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
}
